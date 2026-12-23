//! MT5700M modem temperature, bridged from the latest `luci-app-mt5700`.
//!
//! Current `luci-app-mt5700` (v2.x, `mt5700d` backend) no longer exposes the old
//! loopback TCP JSON-RPC port (8765): it owns the modem serial port and serves
//! RPC over the ubus object `mt5700d` (method `at`, params `cmd` and optional
//! `auth_key`). Its `at` handler also resolves `AT^CHIPTEMP?` through its
//! in-memory state cache, so asking it throttled over ubus reuses the manager's
//! own readings instead of fighting its pages for the serial port.
//!
//! This daemon keeps its own cache file (`Paths::module_cache`) so sensor reads
//! stay lock-free and independent of manager page visits. The ubus call runs on
//! a short-lived worker thread: a slow or wedged AT queue never blocks the fan
//! control loop. Authentication uses UCI `mt5700d.config.ubus_auth_key` (never the
//! external WebSocket `websocket_auth_key`).

use crate::paths::Paths;
use crate::platform::{self, BoundedRun};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

/// Hard deadline for the background `ubus` helper process. Runs off the
/// control thread, so even a timeout cannot delay a fan decision.
const UBUS_TIMEOUT: Duration = Duration::from_secs(4);

/// One chip temperature query at most per interval. Also touches the read
/// window of `mt5700d`'s own `AT^CHIPTEMP?` cache rule so warm background
/// refresh stays active while this daemon is running.
pub const REFRESH_SECS: u64 = 15;

/// The modem reports failed sensors as 65535 in 0.1 °C units, the same
/// sentinel the manager's own parser drops.
const CHIPTEMP_FAIL_RAW: i32 = 65535;
const CHIPTEMP_RAW_MIN: i32 = crate::sensor::TEMP_MIN_C * 10;
const CHIPTEMP_RAW_MAX: i32 = crate::sensor::TEMP_MAX_C * 10;

struct InFlightGuard(Arc<AtomicBool>);

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Rate-limited, non-blocking module cache refresher held by the daemon loop.
pub struct Refresher {
    last_query: Option<u64>,
    in_flight: Arc<AtomicBool>,
}

impl Default for Refresher {
    fn default() -> Self {
        Self {
            last_query: None,
            in_flight: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl Refresher {
    pub fn refresh(&mut self, paths: &Paths, now: u64) {
        if !self.should_refresh(paths, now) {
            return;
        }
        if self.in_flight.swap(true, Ordering::AcqRel) {
            return;
        }
        self.last_query = Some(now);
        let worker_paths = paths.clone();
        let flag = Arc::clone(&self.in_flight);
        let spawned = std::thread::Builder::new()
            .name("h5fan-modem-temp".to_string())
            .spawn(move || {
                let _guard = InFlightGuard(flag);
                query_and_store(&worker_paths, now);
            });
        if spawned.is_err() {
            self.in_flight.store(false, Ordering::Release);
        }
    }

    fn should_refresh(&self, paths: &Paths, now: u64) -> bool {
        if paths.mt5700_ubus_object.is_none() {
            return false;
        }
        !self
            .last_query
            .is_some_and(|previous| now.saturating_sub(previous) < REFRESH_SECS)
    }

    /// Synchronous, injectable core used by deterministic throttle tests.
    pub fn refresh_with(
        &mut self,
        paths: &Paths,
        now: u64,
        mut query: impl FnMut(&Paths, u64) -> Option<f64>,
    ) {
        if !self.should_refresh(paths, now) {
            return;
        }
        self.last_query = Some(now);
        query(paths, now);
    }
}

/// Ask `mt5700d` over ubus for chip temperatures and store the hottest one in
/// the fan plugin's own cache file. Returns the stored temperature.
pub fn query_and_store(paths: &Paths, now: u64) -> Option<f64> {
    let data = query_chip_temp_data(paths)?;
    let temperature = chip_temp_max(&data)?;
    store_cache(&paths.module_cache, now, temperature)?;
    Some(temperature)
}

fn query_chip_temp_data(paths: &Paths) -> Option<String> {
    query_chip_temp_data_with(paths, &|program, args, limit| {
        platform::run_bounded(program, args, limit)
    })
}

fn query_chip_temp_data_with(
    paths: &Paths,
    runner: &dyn Fn(&str, &[&str], Duration) -> BoundedRun,
) -> Option<String> {
    let object = paths.mt5700_ubus_object.as_deref()?.trim();
    if object.is_empty() {
        return None;
    }
    let auth_key = std::env::var("H5000M_FAN_MT5700_UBUS_KEY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| read_auth_key(&paths.mt5700_uci_config));

    let payload = if auth_key.is_empty() {
        "{\"cmd\":\"AT^CHIPTEMP?\"}".to_string()
    } else {
        format!(
            "{{\"cmd\":\"AT^CHIPTEMP?\",\"auth_key\":\"{}\"}}",
            json_escape(&auth_key)
        )
    };
    let program = paths.ubus_bin.to_string_lossy().to_string();
    match runner(&program, &["call", object, &payload], UBUS_TIMEOUT) {
        BoundedRun::Completed(stdout) => extract_at_data(&stdout),
        BoundedRun::TimedOut | BoundedRun::Failed => None,
    }
}

fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 8);
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            other => out.push(other),
        }
    }
    out
}

/// Read `option ubus_auth_key` from `/etc/config/mt5700d`. File parsing avoids
/// an extra `uci` process on every refresh; quoting rules cover UCI's single
/// and double quoted strings as well as bare tokens.
fn read_auth_key(config_path: &Path) -> String {
    let Ok(text) = std::fs::read_to_string(config_path) else {
        return String::new();
    };
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with('#') || !line.starts_with("option") {
            continue;
        }
        let rest = line["option".len()..].trim_start();
        let (name, after_name) = take_uci_token(rest);
        if name != "ubus_auth_key" {
            continue;
        }
        let (value, _) = take_uci_token(after_name.trim_start());
        if !value.is_empty() {
            return value;
        }
    }
    String::new()
}

fn take_uci_token(input: &str) -> (String, &str) {
    let mut chars = input.char_indices().peekable();
    let Some(&(_, first)) = chars.peek() else {
        return (String::new(), "");
    };
    if first == '\'' || first == '"' {
        chars.next();
        let mut out = String::new();
        while let Some((_index, ch)) = chars.next() {
            if ch == '\\' {
                if let Some((_, next)) = chars.next() {
                    out.push(next);
                }
                continue;
            }
            if ch == first {
                let next_index = chars.peek().map(|(i, _)| *i).unwrap_or(input.len());
                return (out, &input[next_index..]);
            }
            out.push(ch);
        }
        return (out, "");
    }
    let end = input
        .char_indices()
        .find(|(_, c)| c.is_whitespace() || *c == '#')
        .map(|(i, _)| i)
        .unwrap_or(input.len());
    (input[..end].to_string(), &input[end..])
}

fn extract_at_data(reply: &str) -> Option<String> {
    let fields = parse_object(reply)?;
    if fields.iter().any(|(key, value)| {
        key == "success" && matches!(value, JsonField::Literal(lit) if lit == "false")
    }) {
        return None;
    }
    fields.into_iter().find_map(|(key, value)| match value {
        JsonField::String(text) if key == "data" && !text.trim().is_empty() => Some(text),
        _ => None,
    })
}

#[derive(Debug)]
enum JsonField {
    String(String),
    Literal(String),
}

struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }

    fn expect(&mut self, byte: u8) -> bool {
        if self.peek() == Some(byte) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn parse_hex4(&mut self) -> Option<u32> {
        if self.pos + 4 > self.bytes.len() {
            return None;
        }
        let text = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4]).ok()?;
        self.pos += 4;
        u32::from_str_radix(text, 16).ok()
    }

    fn parse_string(&mut self) -> Option<String> {
        if !self.expect(b'"') {
            return None;
        }
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let byte = self.bytes[self.pos];
            self.pos += 1;
            match byte {
                b'"' => return Some(out),
                b'\\' => {
                    let esc = *self.bytes.get(self.pos)?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let mut code = self.parse_hex4()?;
                            if (0xd800..=0xdbff).contains(&code)
                                && self.bytes.get(self.pos) == Some(&b'\\')
                                && self.bytes.get(self.pos + 1) == Some(&b'u')
                            {
                                let saved = self.pos;
                                self.pos += 2;
                                if let Some(low) = self.parse_hex4() {
                                    if (0xdc00..=0xdfff).contains(&low) {
                                        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                                    } else {
                                        self.pos = saved;
                                    }
                                } else {
                                    self.pos = saved;
                                }
                            }
                            out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
                        }
                        other => out.push(other as char),
                    }
                }
                _ => {
                    // Multi-byte UTF-8 sequences are copied back through their
                    // original slice so non-ASCII AT text survives intact.
                    let start = self.pos - 1;
                    if byte >= 0x80 {
                        while self.pos < self.bytes.len() && (self.bytes[self.pos] & 0xc0) == 0x80 {
                            self.pos += 1;
                        }
                    }
                    if let Ok(text) = std::str::from_utf8(&self.bytes[start..self.pos]) {
                        out.push_str(text);
                    }
                }
            }
        }
        None
    }

    fn skip_nested(&mut self) -> bool {
        let open = self.bytes[self.pos];
        let close = if open == b'{' { b'}' } else { b']' };
        let mut depth = 0usize;
        while self.pos < self.bytes.len() {
            let byte = self.bytes[self.pos];
            if byte == b'"' {
                if self.parse_string().is_none() {
                    return false;
                }
                continue;
            }
            self.pos += 1;
            if byte == open {
                depth += 1;
            } else if byte == close {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return true;
                }
            }
        }
        false
    }

    fn parse_value(&mut self) -> Option<JsonField> {
        match self.peek()? {
            b'"' => self.parse_string().map(JsonField::String),
            b'{' | b'[' => {
                self.skip_nested();
                Some(JsonField::Literal("null".to_string()))
            }
            _ => {
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && !matches!(self.bytes[self.pos], b',' | b'}' | b']')
                    && !self.bytes[self.pos].is_ascii_whitespace()
                {
                    self.pos += 1;
                }
                if start == self.pos {
                    return None;
                }
                let text = std::str::from_utf8(&self.bytes[start..self.pos]).ok()?;
                Some(JsonField::Literal(text.to_string()))
            }
        }
    }
}

/// Parse a flat JSON object from `ubus call` output (pretty-printed with tabs or
/// compact), skipping any nested members cleanly.
fn parse_object(input: &str) -> Option<Vec<(String, JsonField)>> {
    let mut cursor = Cursor {
        bytes: input.as_bytes(),
        pos: 0,
    };
    if !cursor.expect(b'{') {
        return None;
    }
    let mut out = Vec::new();
    loop {
        if cursor.peek()? == b'}' {
            return Some(out);
        }
        let key = cursor.parse_string()?;
        if !cursor.expect(b':') {
            return None;
        }
        let value = cursor.parse_value()?;
        out.push((key, value));
        match cursor.peek()? {
            b',' => {
                cursor.pos += 1;
            }
            b'}' => return Some(out),
            _ => return None,
        }
    }
}

/// Reduce the twelve die readings to their hottest plausible value. Failed
/// sensors report the 65535 sentinel and are dropped like the manager's own
/// parser does; a reply without a single usable reading is no reading.
fn chip_temp_max(data: &str) -> Option<f64> {
    let line = data
        .lines()
        .map(str::trim_start)
        .find(|line| line.starts_with("^CHIPTEMP:"))?;
    let values = line["^CHIPTEMP:".len()..].trim();
    let mut hottest: Option<i32> = None;
    for field in values.split(',') {
        let Ok(raw) = field.trim().parse::<i32>() else {
            return None;
        };
        if raw == CHIPTEMP_FAIL_RAW || !(CHIPTEMP_RAW_MIN..=CHIPTEMP_RAW_MAX).contains(&raw) {
            continue;
        }
        hottest = hottest.max(Some(raw));
    }
    hottest.map(|raw| raw as f64 / 10.0)
}

/// Publish atomically: temporary file in the same directory, then rename.
fn store_cache(path: &Path, updated: u64, temperature: f64) -> Option<()> {
    let parent = path.parent()?;
    std::fs::create_dir_all(parent).ok()?;
    let temporary = path.with_extension(format!("{}.tmp", platform::process_id()));
    std::fs::write(
        &temporary,
        format!("temperature={temperature:.1}\nupdated={updated}\nsource=ubus-mt5700d\n"),
    )
    .ok()?;
    std::fs::rename(&temporary, path).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::Paths;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Mutex};

    fn reply_with(data: &str) -> String {
        format!("{{\n\t\"success\": true,\n\t\"data\": \"{data}\"\n}}\n")
    }

    const LIVE_REPLY: &str = concat!(
        "{\n\t\"success\": true,\n\t\"data\": \"^CHIPTEMP: 421,407,397,427,420,420,",
        "440,450,450,460,430,430\\r\\nOK\"\n}\n"
    );

    fn write_executable(path: &Path, body: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn parses_pretty_and_compact_ubus_json() {
        let line = reply_with("^CHIPTEMP: 421\\r\\nOK");
        assert_eq!(
            extract_at_data(&line).as_deref(),
            Some("^CHIPTEMP: 421\r\nOK")
        );
        assert_eq!(
            extract_at_data("{\"data\":\"^CHIPTEMP: 380\\r\\nOK\",\"success\":true}").as_deref(),
            Some("^CHIPTEMP: 380\r\nOK")
        );
        assert_eq!(
            extract_at_data("{\"success\":false,\"error\":\"busy\"}"),
            None
        );
        assert_eq!(extract_at_data("{\"meta\":{\"data\":\"wrong\"}}"), None);
        assert_eq!(extract_at_data("not json"), None);
        // UTF-8 and surrogate pairs in JSON strings survive decoding.
        assert_eq!(
            extract_at_data("{\"data\":\"温度 \\ud83d\\ude80\"}").as_deref(),
            Some("温度 🚀")
        );
    }

    #[test]
    fn reads_uci_auth_key_with_single_and_double_quotes() {
        let root = std::env::temp_dir().join(format!(
            "h5fan-uci-key-{}-{}",
            std::process::id(),
            platform::wall_now()
        ));
        let config = root.join("mt5700d");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            &config,
            "config mt5700d 'config'\n\toption websocket_auth_key 'ws-only'\n\toption ubus_auth_key 'ub secret'\n",
        )
        .unwrap();
        assert_eq!(read_auth_key(&config), "ub secret");
        std::fs::write(&config, "option ubus_auth_key \"key\\\"42\" # tail\n").unwrap();
        assert_eq!(read_auth_key(&config), "key\"42");
        assert_eq!(read_auth_key(&root.join("missing")), "");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn passes_auth_key_to_ubus_call_and_caches_own_reading() {
        let root = std::env::temp_dir().join(format!(
            "h5fan-ubus-args-{}-{}",
            std::process::id(),
            platform::wall_now()
        ));
        let mut paths = Paths::sandbox(&root);
        paths.mt5700_ubus_object = Some("mt5700d".to_string());
        std::fs::create_dir_all(paths.mt5700_uci_config.parent().unwrap()).unwrap();
        std::fs::write(&paths.mt5700_uci_config, "option ubus_auth_key 'sekret'\n").unwrap();

        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_in = Arc::clone(&seen);
        let runner = move |program: &str, args: &[&str], limit: Duration| {
            seen_in.lock().unwrap().push((
                program.to_string(),
                args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
                limit,
            ));
            BoundedRun::Completed(reply_with("^CHIPTEMP: 410,470,65535"))
        };
        let data = query_chip_temp_data_with(&paths, &runner).unwrap();
        assert_eq!(chip_temp_max(&data), Some(47.0));

        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, paths.ubus_bin.to_string_lossy());
        assert_eq!(calls[0].1[0], "call");
        assert_eq!(calls[0].1[1], "mt5700d");
        assert_eq!(
            calls[0].1[2],
            "{\"cmd\":\"AT^CHIPTEMP?\",\"auth_key\":\"sekret\"}"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn end_to_end_with_a_mock_ubus_binary() {
        let root = std::env::temp_dir().join(format!(
            "h5fan-ubus-e2e-{}-{}",
            std::process::id(),
            platform::wall_now()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let mut paths = Paths::sandbox(&root);
        paths.mt5700_ubus_object = Some("mt5700d".to_string());
        std::fs::create_dir_all(paths.mt5700_uci_config.parent().unwrap()).unwrap();
        std::fs::write(&paths.mt5700_uci_config, "option ubus_auth_key 'k123'\n").unwrap();

        // Mock ubus asserts the exact argv shape and emits pretty JSON like /bin/ubus.
        let script = r#"#!/bin/sh
[ "$1" = call ] && [ "$2" = mt5700d ] || exit 4
case "$3" in *AT*CHIPTEMP*k123*) ;; *) exit 1;; esac
cat <<'EOF'
{"success":true,"data":"^CHIPTEMP: 421,407,397,427,420,420,440,450,450,460,430,430\r\nOK"}
EOF
"#;
        write_executable(&paths.ubus_bin, script);

        assert_eq!(query_and_store(&paths, 1_700_000_100), Some(46.0));
        let text = std::fs::read_to_string(&paths.module_cache).unwrap();
        assert_eq!(
            text,
            "temperature=46.0\nupdated=1700000100\nsource=ubus-mt5700d\n"
        );
        assert!(!paths.module_cache.starts_with("/var/run/mt5700m"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reduces_the_live_reply_to_the_hottest_die() {
        assert_eq!(chip_temp_max("garbage"), None);
        let data = extract_at_data(LIVE_REPLY).unwrap();
        assert_eq!(chip_temp_max(&data), Some(46.0));
    }

    #[test]
    fn drops_failed_and_out_of_range_sensors() {
        let data = "^CHIPTEMP: 65535,65535,420,99999,-9999,430,430";
        assert_eq!(chip_temp_max(data), Some(43.0));
        assert_eq!(chip_temp_max("^CHIPTEMP: 65535,65535"), None);
        assert_eq!(chip_temp_max("^CHIPTEMP: 421,abc"), None);
    }

    #[test]
    fn stores_the_cache_atomically_in_its_own_directory() {
        let root = std::env::temp_dir().join(format!(
            "h5fan-modem-store-{}-{}",
            std::process::id(),
            platform::wall_now()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let paths = Paths::sandbox(&root);
        assert_eq!(
            paths.module_cache,
            root.join("var/run/h5000m-fancontrol/modem-temperature")
        );
        assert!(paths.mt5700_ubus_object.is_none());

        assert_eq!(
            store_cache(&paths.module_cache, 1_700_000_000, 46.0),
            Some(())
        );
        let text = std::fs::read_to_string(&paths.module_cache).unwrap();
        assert_eq!(
            text,
            "temperature=46.0\nupdated=1700000000\nsource=ubus-mt5700d\n"
        );
        let leftovers: Vec<_> = std::fs::read_dir(paths.module_cache.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refresh_is_throttled_and_disabled_without_ubus_object() {
        let root = std::env::temp_dir().join(format!(
            "h5fan-modem-refresh-{}-{}",
            std::process::id(),
            platform::wall_now()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let mut paths = Paths::sandbox(&root);
        paths.mt5700_ubus_object = Some("mt5700d".to_string());

        let calls = std::cell::Cell::new(0u32);
        let query = |_: &Paths, _: u64| {
            calls.set(calls.get() + 1);
            None
        };
        let mut refresher = Refresher::default();

        refresher.refresh_with(&paths, 100, query);
        refresher.refresh_with(&paths, 100 + REFRESH_SECS - 1, query);
        assert_eq!(
            calls.get(),
            1,
            "within the refresh window nothing queries again"
        );

        refresher.refresh_with(&paths, 100 + REFRESH_SECS, query);
        assert_eq!(calls.get(), 2);

        let disabled = Paths::sandbox(&root);
        refresher.refresh_with(&disabled, 1_000, query);
        assert_eq!(calls.get(), 2, "disabled bridge never queries");
    }

    #[test]
    fn async_refresh_never_blocks_caller_and_releases_in_flight_flag() {
        let root = std::env::temp_dir().join(format!(
            "h5fan-async-refresh-{}-{}",
            std::process::id(),
            platform::wall_now()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let mut paths = Paths::sandbox(&root);
        paths.mt5700_ubus_object = Some("mt5700d".to_string());
        let counter = root.join("calls");
        let script = format!(
            "#!/bin/sh\necho x >> '{}'\nsleep 0.3\nprintf '%s\\n' '{{\"success\":true,\"data\":\"^CHIPTEMP: 450\"}}'\n",
            counter.display()
        );
        write_executable(&paths.ubus_bin, &script);

        let mut refresher = Refresher::default();
        let started = std::time::Instant::now();
        refresher.refresh(&paths, 1_000);
        assert!(
            started.elapsed() < Duration::from_millis(80),
            "caller must not wait on ubus"
        );
        // Second call while the worker is still sleeping is coalesced.
        refresher.refresh(&paths, 1_000 + REFRESH_SECS);
        std::thread::sleep(Duration::from_millis(700));
        let calls_text = std::fs::read_to_string(&counter).unwrap_or_default();
        assert_eq!(
            calls_text.lines().count(),
            1,
            "in-flight guard coalesces overlaps"
        );
        assert!(std::fs::read_to_string(&paths.module_cache)
            .unwrap()
            .contains("temperature=45.0"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
