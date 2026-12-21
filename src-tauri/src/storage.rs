//! The wallet's file, `wallet.json`, read and written only here.
//!
//! The webview gets three commands over four named keys, never a path. It
//! used tauri-plugin-store, whose `load` takes any path from the page: `..`,
//! absolute and UNC paths escape the app's folder, so script in the webview
//! could read and write files anywhere (a command file in the Startup folder,
//! a shell profile) and run code outside the app.
//!
//! A save goes to a temporary file, flushed to disk, which then replaces the
//! old file in one rename: a crash or a full disk leaves the previous file
//! whole. A file that exists but cannot be read or parsed is an error, never
//! "no wallet", and is never overwritten, so the app cannot offer to create a
//! new wallet over a damaged one. The format is the plugin's: a JSON object.

use serde_json::{Map, Value};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The keys the app stores. Anything else is refused.
pub const KEYS: [&str; 4] = ["vault", "settings", "passwordWait", "unsettledPayment"];

/// The largest value one key may hold, serialized. The vault is under 1 KiB.
const MAX_VALUE_BYTES: usize = 64 * 1024;

pub struct WalletFile {
    path: PathBuf,
    /// Serializes read-modify-write, so two saves at once cannot lose either.
    lock: Mutex<()>,
}

fn check_key(key: &str) -> Result<(), String> {
    if KEYS.contains(&key) {
        Ok(())
    } else {
        Err(format!("Unknown storage key: {key}"))
    }
}

impl WalletFile {
    pub fn new(dir: &Path) -> Self {
        Self { path: dir.join("wallet.json"), lock: Mutex::new(()) }
    }

    fn read(&self) -> Result<Map<String, Value>, String> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Map::new()),
            Err(e) => {
                return Err(format!("The wallet file {} could not be read: {e}", self.path.display()))
            }
        };
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(map)) => Ok(map),
            _ => Err(format!(
                "The wallet file {} is damaged, so the app left it untouched.",
                self.path.display()
            )),
        }
    }

    fn write(&self, map: &Map<String, Value>) -> Result<(), String> {
        let failed = |e: std::io::Error| {
            format!("The wallet file {} could not be saved: {e}", self.path.display())
        };
        if let Some(dir) = self.path.parent() {
            fs::create_dir_all(dir).map_err(failed)?;
        }
        let bytes = serde_json::to_vec_pretty(map).map_err(|e| e.to_string())?;
        let temp = self.path.with_extension("json.tmp");
        {
            let mut file = File::create(&temp).map_err(failed)?;
            file.write_all(&bytes).map_err(failed)?;
            file.sync_all().map_err(failed)?;
        }
        // Replaces the old file in one step (MoveFileEx with replace on Windows).
        fs::rename(&temp, &self.path).map_err(failed)
    }

    fn guard(&self) -> Result<std::sync::MutexGuard<'_, ()>, String> {
        self.lock.lock().map_err(|_| "The wallet file is busy after an earlier error.".to_string())
    }

    pub fn get(&self, key: &str) -> Result<Option<Value>, String> {
        check_key(key)?;
        let _guard = self.guard()?;
        Ok(self.read()?.remove(key))
    }

    pub fn set(&self, key: &str, value: Value) -> Result<(), String> {
        check_key(key)?;
        let size = serde_json::to_vec(&value).map(|b| b.len()).unwrap_or(usize::MAX);
        if size > MAX_VALUE_BYTES {
            return Err(format!("Refusing to store {size} bytes under {key}"));
        }
        let _guard = self.guard()?;
        // A damaged file fails here, so it is never overwritten.
        let mut map = self.read()?;
        map.insert(key.to_string(), value);
        self.write(&map)
    }

    pub fn delete(&self, key: &str) -> Result<(), String> {
        check_key(key)?;
        let _guard = self.guard()?;
        let mut map = self.read()?;
        if map.remove(key).is_some() {
            self.write(&map)?;
        }
        Ok(())
    }
}

#[tauri::command]
pub fn storage_get(file: tauri::State<'_, WalletFile>, key: String) -> Result<Option<Value>, String> {
    file.get(&key)
}

#[tauri::command]
pub fn storage_set(file: tauri::State<'_, WalletFile>, key: String, value: Value) -> Result<(), String> {
    file.set(&key, value)
}

#[tauri::command]
pub fn storage_delete(file: tauri::State<'_, WalletFile>, key: String) -> Result<(), String> {
    file.delete(&key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    /// A fresh, empty folder for one test.
    fn folder() -> PathBuf {
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("lumen-storage-test-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_missing_file_reads_as_empty() {
        let file = WalletFile::new(&folder());
        assert_eq!(file.get("vault").unwrap(), None);
    }

    #[test]
    fn stores_reads_and_deletes_a_key() {
        let file = WalletFile::new(&folder());
        file.set("settings", json!({ "network": "mainnet" })).unwrap();
        assert_eq!(file.get("settings").unwrap(), Some(json!({ "network": "mainnet" })));
        file.delete("settings").unwrap();
        assert_eq!(file.get("settings").unwrap(), None);
    }

    #[test]
    fn refuses_any_key_it_does_not_know_including_paths() {
        let dir = folder();
        let file = WalletFile::new(&dir);
        for key in ["../../evil", "C:\\Windows\\x", "\\\\host\\share\\x", "vault/../x", "other"] {
            assert!(file.set(key, json!(1)).is_err(), "set {key}");
            assert!(file.get(key).is_err(), "get {key}");
            assert!(file.delete(key).is_err(), "delete {key}");
        }
        // Nothing was written anywhere.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    }

    #[test]
    fn a_damaged_file_is_an_error_and_is_never_overwritten() {
        let dir = folder();
        fs::write(dir.join("wallet.json"), b"{\"vault\": {\"v\":1}, trunc").unwrap();
        let file = WalletFile::new(&dir);
        assert!(file.get("vault").is_err());
        assert!(file.set("settings", json!({})).is_err());
        assert!(file.delete("vault").is_err());
        assert_eq!(fs::read(dir.join("wallet.json")).unwrap(), b"{\"vault\": {\"v\":1}, trunc");
    }

    #[test]
    fn a_file_that_is_not_an_object_is_damaged_too() {
        let dir = folder();
        fs::write(dir.join("wallet.json"), b"[1,2,3]").unwrap();
        assert!(WalletFile::new(&dir).get("vault").is_err());
    }

    #[test]
    fn a_save_leaves_a_complete_file_and_no_temporary_one() {
        let dir = folder();
        let file = WalletFile::new(&dir);
        file.set("vault", json!({ "v": 1, "salt": "aa" })).unwrap();
        file.set("settings", json!({ "receiveIndex": 3 })).unwrap();
        let names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["wallet.json".to_string()]);
        let saved: Value = serde_json::from_slice(&fs::read(dir.join("wallet.json")).unwrap()).unwrap();
        assert_eq!(saved, json!({ "vault": { "v": 1, "salt": "aa" }, "settings": { "receiveIndex": 3 } }));
    }

    #[test]
    fn reads_the_file_tauri_plugin_store_wrote_and_keeps_unknown_keys() {
        let dir = folder();
        // The plugin's format: a pretty-printed JSON object of keys.
        fs::write(
            dir.join("wallet.json"),
            b"{\n  \"vault\": {\n    \"v\": 1\n  },\n  \"fromALaterVersion\": true\n}",
        )
        .unwrap();
        let file = WalletFile::new(&dir);
        assert_eq!(file.get("vault").unwrap(), Some(json!({ "v": 1 })));
        file.set("settings", json!({ "autoLockMinutes": 15 })).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(dir.join("wallet.json")).unwrap()).unwrap();
        assert_eq!(saved["fromALaterVersion"], json!(true));
        assert_eq!(saved["vault"], json!({ "v": 1 }));
    }

    #[test]
    fn refuses_an_oversized_value() {
        let file = WalletFile::new(&folder());
        let big = "x".repeat(70 * 1024);
        assert!(file.set("settings", json!(big)).is_err());
    }
}
