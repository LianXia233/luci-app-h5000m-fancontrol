//! MT5700M modem chip temperature consumer (file ring buffer bridge).
//!
//! Since `luci-app-mt5700` v2.3.0, `mt5700d` samples `AT^CHIPTEMP?` on its own
//! schedule every 90 seconds and atomically exports an in-memory ring buffer to
//! the tmpfs file `/var/run/mt5700d/chiptemp-ring` (`version=1` header lines
//! followed by `<epoch_sec> <temp_c>` sample lines, oldest first).
//!
//! This plugin never calls ubus, never sends AT commands and never opens a
//! socket to the modem. It simply reads that local tmpfs text file at the same
//! 90-second cadence from the fan control loop, validates sample freshness and
//! range, and atomically refreshes its own latest snapshot
//! (`Paths::module_cache`) that both the daemon and the stateless status CLI
//! read. When no fresh valid sample exists, the snapshot is removed so the UI
//! explicitly reports "无数据" / "No data".

use crate::paths::Paths;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Read cadence matching `mt5700d`'s 90-second ring export interval.
pub const REFRESH_SECS: u64 = 90;

/// One validated ring sample.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RingSample {
    pub ts: u64,
    pub temp_c: f64,
}

/// Parse the newest valid sample line from an mt5700d ring text buffer.
///
/// Header lines (`key=value`), blank lines and malformed/out-of-range sample
/// lines are ignored. Sentinel temperatures (e.g. 65535 -> 6553.5 °C) fail the
/// -40..=150 °C physical range check.
pub fn parse_ring(text: &str) -> Option<RingSample> {
    let mut newest: Option<RingSample> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.contains('=') {
            continue;
        }
        let mut fields = line.split_whitespace();
        let (Some(ts_raw), Some(temp_raw)) = (fields.next(), fields.next()) else {
            continue;
        };
        if fields.next().is_some() {
            continue;
        }
        let (Ok(ts), Ok(temp_c)) = (ts_raw.parse::<u64>(), temp_raw.parse::<f64>()) else {
            continue;
        };
        if !temp_c.is_finite()
            || !(crate::sensor::TEMP_MIN_C as f64..=crate::sensor::TEMP_MAX_C as f64)
                .contains(&temp_c)
        {
            continue;
        }
        newest = Some(RingSample { ts, temp_c });
    }
    newest
}

fn write_atomic(path: &Path, content: &str) -> io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let stem = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("modem-temperature");
    let tmp: PathBuf = parent.join(format!(".{stem}.{}.tmp", std::process::id()));
    let result = fs::write(&tmp, content).and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Rate-limited 90-second reader held by the daemon control loop.
#[derive(Debug, Default)]
pub struct Refresher {
    last_read: Option<u64>,
}

impl Refresher {
    /// Called on every control-loop iteration; only touches disk every 90 s.
    pub fn refresh(&mut self, paths: &Paths, now: u64) {
        if self
            .last_read
            .is_some_and(|previous| now.saturating_sub(previous) < REFRESH_SECS)
        {
            return;
        }
        self.last_read = Some(now);
        self.read_once(paths, now);
    }

    /// Read the shared ring right now and refresh (or clear) our snapshot.
    /// Returns the stored temperature when a fresh valid sample is available.
    pub fn read_once(&self, paths: &Paths, now: u64) -> Option<f64> {
        let text = fs::read_to_string(&paths.mt5700_ring_cache).ok();
        let sample = text.as_deref().and_then(parse_ring);
        let Some(sample) = sample else {
            let _ = fs::remove_file(&paths.module_cache);
            return None;
        };
        // Reject timestamps from the future beyond a tiny 1-second clock skew,
        // and reject samples older than module_cache_max_age (default 210 s).
        if sample.ts > now.saturating_add(1)
            || now.saturating_sub(sample.ts) > paths.module_cache_max_age
        {
            let _ = fs::remove_file(&paths.module_cache);
            return None;
        }
        let updated = sample.ts.min(now);
        let body = format!(
            "temperature={:.1}\nupdated={}\nsource=mt5700d-ring\n",
            sample.temp_c, updated
        );
        if write_atomic(&paths.module_cache, &body).is_err() {
            return None;
        }
        Some(sample.temp_c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_paths(label: &str) -> (PathBuf, Paths) {
        let root = std::env::temp_dir().join(format!("h5fan-ring-{label}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let paths = Paths::sandbox(&root);
        (root, paths)
    }

    #[test]
    fn parse_ring_reads_last_valid_sample_and_skips_headers() {
        let text = "version=1\ninterval=90\ncount=3\nupdated=1700000120\n1700000000 42.5\n1700000090 43.1\n";
        assert_eq!(
            parse_ring(text),
            Some(RingSample {
                ts: 1_700_000_090,
                temp_c: 43.1
            })
        );
        // Header updated= must not be mistaken for a sample line.
        assert_eq!(parse_ring("version=1\nupdated=1700000120\n"), None);
        assert_eq!(parse_ring("1700000000 6553.5\n"), None);
        assert_eq!(parse_ring("1700000000 250\n"), None);
        assert_eq!(
            parse_ring("1700000000 44.0\nbroken line\n"),
            Some(RingSample {
                ts: 1_700_000_000,
                temp_c: 44.0
            })
        );
    }

    #[test]
    fn refresh_is_throttled_to_90s_and_clears_snapshot_when_ring_missing_or_stale() {
        let (root, paths) = temp_paths("throttle");
        fs::create_dir_all(paths.mt5700_ring_cache.parent().unwrap()).unwrap();
        fs::write(
            &paths.mt5700_ring_cache,
            "version=1\ninterval=90\ncount=1\nupdated=1000\n1000 46.3\n",
        )
        .unwrap();

        let mut refresher = Refresher::default();
        refresher.refresh(&paths, 1000);
        let cached = fs::read_to_string(&paths.module_cache).unwrap();
        assert!(
            cached.contains("temperature=46.3"),
            "46.25 formatted: {cached}"
        );
        assert!(cached.contains("updated=1000"));
        assert!(cached.contains("source=mt5700d-ring"));

        // Ring disappears between 90s ticks: throttled call leaves snapshot
        // alone (sensor freshness check still bounds its age).
        fs::remove_file(&paths.mt5700_ring_cache).unwrap();
        refresher.refresh(&paths, 1000 + REFRESH_SECS - 1);
        assert!(paths.module_cache.exists());

        // At the next 90s boundary, missing ring removes the stale snapshot.
        refresher.refresh(&paths, 1000 + REFRESH_SECS);
        assert!(!paths.module_cache.exists());

        // Old sample (> module_cache_max_age) is rejected immediately.
        fs::write(
            &paths.mt5700_ring_cache,
            format!(
                "version=1\ninterval=90\ncount=1\nupdated={}\n{} 41.0\n",
                5000, 5000
            ),
        )
        .unwrap();
        assert_eq!(
            refresher.read_once(&paths, 5000 + paths.module_cache_max_age + 1),
            None
        );
        assert!(!paths.module_cache.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn future_timestamps_are_not_written_as_fresh() {
        let (root, paths) = temp_paths("future");
        fs::create_dir_all(paths.mt5700_ring_cache.parent().unwrap()).unwrap();
        fs::write(&paths.mt5700_ring_cache, "900 45.0\n").unwrap();
        let refresher = Refresher::default();
        assert_eq!(refresher.read_once(&paths, 1000), Some(45.0));
        assert!(fs::read_to_string(&paths.module_cache)
            .unwrap()
            .contains("updated=900"));

        fs::write(&paths.mt5700_ring_cache, "5000 45.0\n").unwrap();
        assert_eq!(refresher.read_once(&paths, 1000), None);
        assert!(!paths.module_cache.exists());
        let _ = fs::remove_dir_all(&root);
    }
}
