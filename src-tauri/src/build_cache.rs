// A single successful build, scoped to this process. Never trust a partial scan.
use sha2::{Digest, Sha256};
use std::{fs, path::{Path, PathBuf}};

pub struct BuildCache {
    pub inputs: Vec<u8>,
    pub outputs: Vec<u8>,
    pub result: serde_json::Value,
}

fn scan(root: &Path, dir: &Path, hash: &mut Sha256, remaining: &mut usize) -> Option<()> {
    let mut paths = Vec::new();
    for item in fs::read_dir(dir).ok()? {
        *remaining = remaining.checked_sub(1)?;
        let path = item.ok()?.path();
        if dir == root && path == root.join(".latex-tools") { continue; }
        paths.push(path);
    }
    paths.sort();
    for path in paths {
        let meta = fs::symlink_metadata(&path).ok()?;
        if meta.is_dir() {
            scan(root, &path, hash, remaining)?;
        } else if !meta.is_file() {
            return None;
        }
        let name = path.as_os_str().as_encoded_bytes();
        hash.update(name.len().to_le_bytes());
        hash.update(name);
        if meta.is_file() {
            hash.update(meta.len().to_le_bytes());
            if meta.len() < 512 * 1024 {
                hash.update(fs::read(&path).ok()?);
            } else {
                hash.update(meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos().to_le_bytes());
            }
        }
    }
    Some(())
}

pub async fn inputs(root: PathBuf, main: PathBuf) -> Option<Vec<u8>> {
    tokio::task::spawn_blocking(move || {
        let mut hash = Sha256::new();
        hash.update(main.as_os_str().as_encoded_bytes());
        scan(&root, &root, &mut hash, &mut 4000)?;
        Some(hash.finalize().to_vec())
    }).await.ok()?
}

pub fn outputs(dir: &Path, stem: &str) -> Option<Vec<u8>> {
    let mut hash = Sha256::new();
    for suffix in ["pdf", "synctex.gz"] {
        let meta = fs::symlink_metadata(dir.join(format!("{stem}.{suffix}"))).ok()?;
        if !meta.is_file() || meta.len() == 0 { return None; }
        hash.update(meta.len().to_le_bytes());
        hash.update(meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos().to_le_bytes());
    }
    Some(hash.finalize().to_vec())
}
