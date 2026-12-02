//! Fault-injectable WebDAV shared by the sync simulation's device sessions.

use lyo_core::sync::WebDavClient;
use lyo_core::{CoreError, Result};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

#[derive(Debug, Default)]
struct Repository {
    files: BTreeMap<String, Vec<u8>>,
    directories: BTreeSet<String>,
    unauthorized_writes: usize,
}

#[derive(Debug, Default, Clone)]
pub struct MockKoofrWebDav {
    repository: Rc<RefCell<Repository>>,
    actor: String,
    pub offline: bool,
    pub truncate_next_upload: bool,
    pub interrupt_next_move: bool,
    pub hide_first_remote_segment: bool,
    pub corrupt_next_read: bool,
}

impl MockKoofrWebDav {
    pub fn session(&self, device: &str) -> Self {
        Self {
            repository: self.repository.clone(),
            actor: device.into(),
            ..Self::default()
        }
    }

    pub fn unauthorized_writes(&self) -> usize {
        self.repository.borrow().unauthorized_writes
    }

    fn check_online(&self) -> Result<()> {
        if self.offline {
            return Err(CoreError::Io(String::from("simulated WebDAV 503")));
        }
        Ok(())
    }

    fn check_actor(&self, path: &str) -> Result<()> {
        if let Some((_, suffix)) = path.split_once("/devices/") {
            let owner = suffix.split('/').next().unwrap_or_default();
            if owner != self.actor {
                self.repository.borrow_mut().unauthorized_writes += 1;
                return Err(CoreError::Integrity(String::from(
                    "cross-device WebDAV write",
                )));
            }
        }
        Ok(())
    }
}

impl WebDavClient for MockKoofrWebDav {
    fn list_dir(&mut self, dir: &str) -> Result<Vec<String>> {
        self.check_online()?;
        let repo = self.repository.borrow();
        if !repo.directories.contains(dir) {
            return Err(CoreError::NotFound);
        }
        let prefix = format!("{dir}/");
        let names = repo
            .files
            .keys()
            .chain(&repo.directories)
            .filter_map(|path| path.strip_prefix(&prefix))
            .filter_map(|relative| relative.split('/').next())
            .filter(|name| !name.is_empty())
            .collect::<BTreeSet<_>>();
        Ok(names
            .into_iter()
            .rev()
            .filter(|name| {
                !(self.hide_first_remote_segment
                    && !dir.ends_with(&format!("/{}/segments", self.actor))
                    && name.starts_with("000000000001-"))
            })
            .map(String::from)
            .collect())
    }

    fn get_bytes(&mut self, path: &str) -> Result<Vec<u8>> {
        self.check_online()?;
        let mut bytes = self
            .repository
            .borrow()
            .files
            .get(path)
            .cloned()
            .ok_or(CoreError::NotFound)?;
        if path.ends_with(".lseg") && std::mem::take(&mut self.corrupt_next_read) {
            bytes.pop();
        }
        Ok(bytes)
    }

    fn put_bytes(&mut self, path: &str, bytes: &[u8]) -> Result<()> {
        self.check_online()?;
        self.check_actor(path)?;
        let is_cursor = path.ends_with("/cursors.json");
        let is_immutable =
            path.ends_with(".lseg") || path.ends_with(".lckp") || path.contains("/blobs/");
        if self.repository.borrow().files.contains_key(path) && (is_immutable || !is_cursor) {
            return Err(CoreError::Integrity(String::from(
                "attempt to overwrite immutable file",
            )));
        }
        let mut bytes = bytes.to_vec();
        if std::mem::take(&mut self.truncate_next_upload) {
            bytes.truncate(bytes.len() / 2);
        }
        self.repository
            .borrow_mut()
            .files
            .insert(path.into(), bytes);
        Ok(())
    }

    fn move_path(&mut self, from: &str, to: &str) -> Result<()> {
        self.check_online()?;
        self.check_actor(from)?;
        self.check_actor(to)?;
        if std::mem::take(&mut self.interrupt_next_move) {
            return Err(CoreError::Io(String::from("interrupted MOVE")));
        }
        let mut repo = self.repository.borrow_mut();
        if repo.files.contains_key(to) {
            let is_cursor = to.ends_with("/cursors.json");
            if !is_cursor {
                return Err(CoreError::Integrity(String::from(
                    "attempt to overwrite immutable file",
                )));
            }
        }
        let bytes = repo.files.remove(from).ok_or(CoreError::NotFound)?;
        repo.files.insert(to.into(), bytes);
        Ok(())
    }

    fn head_size(&mut self, path: &str) -> Result<u64> {
        self.check_online()?;
        self.repository
            .borrow()
            .files
            .get(path)
            .and_then(|bytes| u64::try_from(bytes.len()).ok())
            .ok_or(CoreError::NotFound)
    }

    fn mkcol_all(&mut self, dir: &str) -> Result<()> {
        self.check_online()?;
        self.check_actor(dir)?;
        let mut repo = self.repository.borrow_mut();
        let mut path = String::new();
        for component in dir.split('/').filter(|part| !part.is_empty()) {
            path.push('/');
            path.push_str(component);
            repo.directories.insert(path.clone());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Simulator {
    pub seed: u64,
}

impl Simulator {
    pub const fn new(seed: u64) -> Self {
        Self { seed }
    }

    pub fn step(&mut self) -> u64 {
        self.seed = self
            .seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.seed
    }
}
