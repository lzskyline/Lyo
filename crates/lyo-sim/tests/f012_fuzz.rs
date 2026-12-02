#![allow(clippy::expect_used)]

use loro::{ExportMode, LoroDoc, LoroMap, LoroText};
use lyo_core::projection::{build_document_ast, extract_document_ast, DocumentNode};
use lyo_core::sync::{
    ChannelHealth, KoofrWebDavTransport, PullBatchesOutput, PulledBatch, SyncChannel, SyncEngine,
    SyncTransport, WebDavClient,
};
use lyo_core::{CoreError, VaultStorage};
use lyo_sim::{MockKoofrWebDav, Simulator};
use lyo_sync_proto::{PushRequest, SyncBatch};
use lyo_sync_server::{bridge_koofr, Database};
use proptest::{prelude::*, test_runner::FileFailurePersistence};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Vps {
    db: Arc<Database>,
    online: bool,
    reverse: bool,
    replay: bool,
}

#[test]
fn mock_koofr_rejects_cross_owner_cursor_writes() {
    let dav = MockKoofrWebDav::default();
    let mut owner =
        KoofrWebDavTransport::new(dav.session("device-a"), "sim", "device-a").expect("owner");
    let result = owner
        .client_mut()
        .put_bytes("/lyo/sync/v1/sim/devices/device-b/cursors.json", b"{}");
    assert!(result.is_err());
    assert_eq!(dav.unauthorized_writes(), 1);
}

impl SyncTransport for Vps {
    fn channel(&self) -> SyncChannel {
        SyncChannel::Vps
    }
    fn health(&mut self) -> lyo_core::Result<ChannelHealth> {
        Ok(ChannelHealth {
            healthy: self.online,
            read_only: false,
            min_client_version: None,
            detail: "simulated VPS".into(),
        })
    }

    fn put_blob(&mut self, hash: &str, bytes: &[u8]) -> lyo_core::Result<()> {
        if format!("{:x}", Sha256::digest(bytes)) != hash {
            return Err(CoreError::ChecksumMismatch);
        }
        let path = self.blob_path(hash)?;
        let parent = path.parent().ok_or(CoreError::NotFound)?;
        std::fs::create_dir_all(parent)
            .map_err(|_| CoreError::Io("create blob directory".into()))?;
        std::fs::write(path, bytes).map_err(|_| CoreError::Io("write blob".into()))?;
        self.db
            .record_blob(hash, i64::try_from(bytes.len()).unwrap_or(i64::MAX))
            .map_err(server_error)
    }

    fn get_blob(&mut self, hash: &str) -> lyo_core::Result<Vec<u8>> {
        std::fs::read(self.blob_path(hash)?).map_err(|_| CoreError::NotFound)
    }

    fn push_batch(&mut self, batch: &SyncBatch) -> lyo_core::Result<String> {
        if !batch.blob_refs.iter().all(|hash| self.db.blob_exists(hash)) {
            return Err(CoreError::NotFound);
        }
        self.db
            .push(&PushRequest {
                batch: batch.clone(),
            })
            .map(|ack| ack.seq.to_string())
            .map_err(server_error)
    }

    fn pull_batches(
        &mut self,
        cursors: &BTreeMap<String, String>,
    ) -> lyo_core::Result<PullBatchesOutput> {
        let after = cursors
            .get("server")
            .and_then(|text| text.parse().ok())
            .unwrap_or(0);
        let after = if self.replay { 0 } else { after };
        let events = self.db.pull(after, 500).map_err(server_error)?.events;
        let next_cursors = events
            .last()
            .map(|event| BTreeMap::from([("server".into(), event.seq.to_string())]))
            .unwrap_or_default();
        let mut batches: Vec<_> = events
            .into_iter()
            .map(|event| PulledBatch {
                peer: "server".into(),
                cursor: event.seq.to_string(),
                batch: event.batch,
            })
            .collect();
        if self.reverse {
            batches.reverse();
        }
        if self.replay {
            batches = (0..10).flat_map(|_| batches.iter().cloned()).collect();
        }
        Ok(PullBatchesOutput {
            batches,
            next_cursors,
            read_only: false,
            min_client_version: None,
        })
    }
}

impl Vps {
    fn blob_path(&self, hash: &str) -> lyo_core::Result<PathBuf> {
        let prefix = hash.get(..2).ok_or(CoreError::NotFound)?;
        Ok(self.db.data_dir().join("blobs").join(prefix).join(hash))
    }
}

fn server_error(error: lyo_sync_server::ServerError) -> CoreError {
    CoreError::Io(error.to_string())
}

struct Device {
    vault: VaultStorage,
    path: PathBuf,
    blobs: PathBuf,
    engine: SyncEngine,
    koofr: KoofrWebDavTransport<MockKoofrWebDav>,
    clock_offset: i64,
}

impl Device {
    fn new(dir: &Path, index: usize, max_schema: u32, offset: i64, dav: &MockKoofrWebDav) -> Self {
        let path = dir.join(format!("device-{index}.db"));
        let vault = VaultStorage::open(&path).expect("device vault");
        let id = vault.vault_status().expect("device status").device_id;
        let engine = SyncEngine::with_max_supported_schema_version(max_schema);
        let blobs = dir.join(format!("device-{index}-blobs"));
        engine
            .sync_once::<Vps, Vps>(&vault, &blobs, None, None, 0)
            .expect("configure schema");
        let koofr =
            KoofrWebDavTransport::new(dav.session(&id), "sim", &id).expect("device transport");
        Self {
            vault,
            path,
            blobs,
            engine,
            koofr,
            clock_offset: offset,
        }
    }

    fn sync(&mut self, vps: &mut Vps, timestamp: i64) -> lyo_core::SyncReport {
        self.engine
            .sync_once(
                &self.vault,
                &self.blobs,
                Some(vps),
                Some(&mut self.koofr),
                timestamp + self.clock_offset,
            )
            .expect("sync round")
    }

    fn reopen(&mut self) {
        self.vault = VaultStorage::open(&self.path).expect("reopened vault");
    }

    fn doc(&self, id: &str) -> LoroDoc {
        LoroDoc::from_snapshot(
            &self
                .vault
                .load_document_state(id)
                .expect("document")
                .snapshot,
        )
        .expect("snapshot")
    }
}

fn node(kind: &str, children: Vec<DocumentNode>) -> DocumentNode {
    DocumentNode {
        kind: kind.into(),
        children,
        attrs: Default::default(),
        text: String::new(),
        marks: Default::default(),
    }
}

fn cell(width: u64) -> DocumentNode {
    let mut cell = node("table_cell", vec![node("paragraph", vec![])]);
    cell.attrs.insert("colspan".into(), width.into());
    cell
}

fn cell_with_span(colspan: u64, rowspan: u64) -> DocumentNode {
    let mut cell = cell(colspan);
    cell.attrs.insert("rowspan".into(), rowspan.into());
    cell
}

fn table_operation(code: u8, step: usize) -> u8 {
    code.wrapping_add(u8::try_from(step).unwrap_or(u8::MAX)) % 8
}

fn apply_table_operation(table: &mut DocumentNode, code: u8, step: usize) {
    if table.children.is_empty() {
        table.children.push(node("table_row", vec![cell(1)]));
    }
    let op = table_operation(code, step);
    match op {
        0 => {
            if let Some(row) = table.children.first_mut() {
                if row.children.len() >= 2 {
                    let right = row.children.remove(1);
                    let left = row.children.first_mut();
                    if let Some(left) = left {
                        let current = left
                            .attrs
                            .get("colspan")
                            .and_then(Value::as_u64)
                            .unwrap_or(1);
                        let merged = current.saturating_add(
                            right
                                .attrs
                                .get("colspan")
                                .and_then(Value::as_u64)
                                .unwrap_or(1),
                        );
                        left.attrs.insert("colspan".into(), merged.into());
                    }
                }
            }
        }
        1 => {
            for row in &mut table.children {
                if let Some(index) = row.children.iter().position(|cell| {
                    cell.attrs
                        .get("colspan")
                        .and_then(Value::as_u64)
                        .is_some_and(|span| span > 1)
                }) {
                    let mut split = row.children.remove(index);
                    split.attrs.insert("colspan".into(), 1_u64.into());
                    row.children.insert(index, split);
                    row.children.insert(index + 1, cell(1));
                    break;
                }
            }
        }
        2 => {
            if let Some((first_row, remaining_rows)) = table.children.split_first_mut() {
                if let Some(second_row) = remaining_rows.first_mut() {
                    let first = first_row.children.first_mut();
                    if let Some(first) = first {
                        first.attrs.insert("rowspan".into(), 2_u64.into());
                        if !second_row.children.is_empty() {
                            second_row.children.remove(0);
                        }
                    }
                }
            }
        }
        3 => {
            if let Some((first_row, remaining_rows)) = table.children.split_first_mut() {
                if let Some(second_row) = remaining_rows.first_mut() {
                    if let Some(first) = first_row.children.first_mut() {
                        let span = first
                            .attrs
                            .get("rowspan")
                            .and_then(Value::as_u64)
                            .unwrap_or(1);
                        if span > 1 {
                            first.attrs.insert("rowspan".into(), 1_u64.into());
                            second_row.children.insert(0, cell(1));
                        }
                    }
                }
            }
        }
        4 => {
            let width = table
                .children
                .first()
                .map(|row| row.children.len().max(1))
                .unwrap_or(1);
            table
                .children
                .push(node("table_row", (0..width).map(|_| cell(1)).collect()));
        }
        5 => {
            if table.children.len() > 1 {
                table.children.pop();
            }
        }
        6 => {
            for row in &mut table.children {
                row.children.push(cell(1));
            }
        }
        _ => {
            for row in &mut table.children {
                if row.children.len() > 1 {
                    row.children.pop();
                }
            }
        }
    }
}

fn table_map(table: &DocumentNode) -> Option<(usize, usize)> {
    let rows = table.children.len();
    let mut occupied = BTreeSet::new();
    let mut width = 0;
    for (y, row) in table.children.iter().enumerate() {
        let mut x = 0;
        for cell in &row.children {
            while occupied.contains(&(x, y)) {
                x += 1;
            }
            let colspan = usize::try_from(
                cell.attrs
                    .get("colspan")
                    .and_then(Value::as_u64)
                    .unwrap_or(1),
            )
            .ok()?;
            let rowspan = usize::try_from(
                cell.attrs
                    .get("rowspan")
                    .and_then(Value::as_u64)
                    .unwrap_or(1),
            )
            .ok()?;
            if colspan == 0 || rowspan == 0 || y + rowspan > rows {
                return None;
            }
            for yy in y..y + rowspan {
                for xx in x..x + colspan {
                    if !occupied.insert((xx, yy)) {
                        return None;
                    }
                }
            }
            x += colspan;
        }
        width = width.max(x);
    }
    (width > 0 && occupied.len() == width * rows).then_some((width, rows))
}

fn normalize_table(table: &mut DocumentNode, width: usize) {
    let rows = table.children.len().max(1);
    let width = width.max(1);
    let mut occupied = vec![vec![false; width]; rows];
    let mut normalized = vec![vec![None; width]; rows];
    for (y, row) in table.children.iter().enumerate() {
        let mut x = 0_usize;
        for source in &row.children {
            while x < width
                && occupied
                    .get(y)
                    .and_then(|row| row.get(x))
                    .copied()
                    .unwrap_or(false)
            {
                x += 1;
            }
            if x >= width {
                break;
            }
            let colspan = source
                .attrs
                .get("colspan")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok())
                .unwrap_or(1)
                .clamp(1, width.saturating_sub(x).max(1));
            let rowspan = source
                .attrs
                .get("rowspan")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok())
                .unwrap_or(1)
                .clamp(1, rows.saturating_sub(y).max(1));
            let mut canonical = cell(1);
            canonical.children.clear();
            canonical.children.push(node("paragraph", Vec::new()));
            if let Some(row) = normalized.get_mut(y) {
                if let Some(slot) = row.get_mut(x) {
                    *slot = Some(canonical);
                }
            }
            for occupied_row in occupied.iter_mut().skip(y).take(rowspan) {
                for slot in occupied_row.iter_mut().skip(x).take(colspan) {
                    *slot = true;
                }
            }
            x += colspan;
        }
    }
    table.children = normalized
        .into_iter()
        .map(|row| {
            node(
                "table_row",
                row.into_iter()
                    .map(|maybe_cell| maybe_cell.unwrap_or_else(|| cell(1)))
                    .collect(),
            )
        })
        .collect();
}

fn tree(device: &Device) -> BTreeMap<String, (Option<String>, String, Option<i64>, bool)> {
    let mut pages = device.vault.list_tree().expect("live pages");
    pages.extend(device.vault.list_trash().expect("trash"));
    pages
        .into_iter()
        .map(|page| {
            (
                page.doc_id,
                (
                    page.parent_id,
                    page.title,
                    page.deleted_at,
                    page.edited_after_delete,
                ),
            )
        })
        .collect()
}

fn projection(device: &Device) -> Vec<(String, String, String)> {
    let conn = Connection::open(&device.path).expect("projection connection");
    let mut stmt = conn
        .prepare(
            "SELECT doc_id,plain_text,content_hash FROM page_index
         UNION ALL SELECT doc_id,title,content_hash FROM doc_fts
         UNION ALL SELECT src,dst,anchor FROM links
         UNION ALL SELECT doc_id,text,hash FROM chunks ORDER BY 1,2,3",
        )
        .expect("projection tables");
    stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .expect("projection rows")
        .collect::<rusqlite::Result<_>>()
        .expect("projection")
}

fn edit(device: &Device, id: &str, batch: &str, schema: u32, f: impl FnOnce(&LoroDoc)) {
    let doc = device.doc(id);
    let before = doc.oplog_vv();
    f(&doc);
    let bytes = doc
        .export(ExportMode::updates(&before))
        .expect("editor delta");
    device
        .vault
        .apply_document_update_with_schema(id, batch, &bytes, "local", schema)
        .expect("local edit");
}

fn edit_table(device: &Device, device_index: usize, operation_codes: &[u8]) {
    let current = extract_document_ast(&device.doc("tables"));
    let mut table = current.children.first().cloned().unwrap_or_else(|| {
        node(
            "table",
            vec![
                node("table_row", vec![cell_with_span(2, 1), cell(1)]),
                node("table_row", vec![cell(1), cell(1), cell(1)]),
                node("table_row", vec![cell(1), cell(1), cell(1)]),
            ],
        )
    });
    for (step, code) in operation_codes.iter().copied().enumerate() {
        apply_table_operation(&mut table, code, step + device_index);
    }
    let updated = node("doc", vec![table]);
    let rebuilt = build_document_ast(&updated).expect("table edit AST");
    let bytes = rebuilt
        .export(ExportMode::all_updates())
        .expect("table edit bytes");
    device
        .vault
        .apply_document_update(
            "tables",
            &format!("table-op-{}-{}", device.clock_offset, device_index),
            &bytes,
            "local",
        )
        .expect("table edit");
}

fn simulate(
    seed: u64,
    device_count: usize,
    operation_codes: Vec<u8>,
    schedule_codes: Vec<u8>,
) -> Result<(), TestCaseError> {
    let dir = tempfile::tempdir().expect("simulation directory");
    let server_dir = dir.path().join("server");
    let mut vps = Vps {
        db: Database::open(&server_dir).expect("VPS database"),
        online: true,
        reverse: true,
        replay: false,
    };
    let dav = MockKoofrWebDav::default();
    let mut random = Simulator::new(seed);
    let mut devices = (0..device_count)
        .map(|i| {
            let offset = i64::try_from(random.step() % 7_200_001).unwrap_or(0) - 3_600_000;
            Device::new(dir.path(), i, if i == 0 { 2 } else { 1 }, offset, &dav)
        })
        .collect::<Vec<_>>();
    let Some((author, replicas)) = devices.split_first_mut() else {
        return Err(TestCaseError::fail("missing author"));
    };
    let root = "root";
    let peer = "peer";
    let future = "future";
    let tables = "tables";
    let pages = [root, peer, future, tables];
    for page in pages {
        author
            .vault
            .create_page_with_id(None, page, page)
            .expect("create base");
    }
    let mut bulk_pages = Vec::new();
    for i in 0..20 {
        let id = format!("bulk-{i}");
        author
            .vault
            .create_page_with_id(None, &id, &id)
            .expect("create bulk page");
        bulk_pages.push(id);
    }

    let raw = format!("{{ \"widget\": \"☕\", \"seed\": {seed} }}");
    let blob = author
        .vault
        .put_blob(&author.blobs, raw.as_bytes(), "text/plain", None, None)
        .expect("CAS");
    let mut unknown = node("unknown_block", vec![]);
    unknown.attrs = json!({"original_type": "future_widget", "raw": raw})
        .as_object()
        .expect("attributes")
        .clone();
    let mut image = node("image", vec![]);
    image
        .attrs
        .insert("src".into(), format!("cas:{}", blob.sha256).into());
    let rich = build_document_ast(&node("doc", vec![unknown, image])).expect("future AST");
    author
        .vault
        .apply_document_update_with_schema(
            future,
            "future-data",
            &rich
                .export(ExportMode::all_updates())
                .expect("future bytes"),
            "local",
            2,
        )
        .expect("future schema write");

    author.sync(&mut vps, 10_000_000);
    for replica in replicas.iter_mut() {
        replica.sync(&mut vps, 10_000_010);
    }
    prop_assert!(replicas.iter().all(|device| device
        .vault
        .load_document_state(future)
        .is_ok_and(|state| state.read_only)));
    prop_assert!(replicas.iter().all(|device| device
        .vault
        .apply_document_update(future, "rejected", &[], "local")
        .is_err()));

    // Start two moves from the same base while disconnected. Their combination would form a cycle.
    author
        .vault
        .move_page(root, Some(peer), 0)
        .expect("first move");
    replicas
        .first()
        .expect("replica")
        .vault
        .move_page(peer, Some(root), 0)
        .expect("second move");
    author
        .vault
        .soft_delete_page(peer, 10_000_020)
        .expect("delete peer");

    let mut intent = BTreeSet::new();
    for (i, device) in std::iter::once(&*author).chain(replicas.iter()).enumerate() {
        let token = format!("⟦{i}-{seed}⟧");
        let follow_up = format!("⟨{i}⟩");
        intent.insert(token.clone());
        intent.insert(follow_up.clone());
        edit(device, peer, &format!("edit-{i}-a"), 1, |doc| {
            doc.get_text("content")
                .insert(0, &token)
                .expect("concurrent insertion");
        });
        edit(device, peer, &format!("edit-{i}-b"), 1, |doc| {
            let text = doc.get_text("content");
            text.insert(text.len_unicode(), &follow_up)
                .expect("dependent insertion");
        });
        edit(device, root, &format!("rich-{i}"), 1, |doc| {
            let root = doc.get_map("doc");
            let block = root
                .insert_container(&format!("rich-{i}"), LoroMap::new())
                .expect("rich map");
            let text = block
                .insert_container("text", LoroText::new())
                .expect("rich text");
            text.insert(0, &token).expect("rich block insertion");
        });
    }
    let table = node(
        "table",
        vec![
            node("table_row", vec![cell_with_span(2, 1), cell(1)]),
            node("table_row", vec![cell(1), cell(1), cell(1)]),
            node("table_row", vec![cell(1), cell(1), cell(1)]),
        ],
    );
    let width = 3;
    let table_doc = build_document_ast(&node("doc", vec![table])).expect("table AST");
    let table_bytes = table_doc
        .export(ExportMode::all_updates())
        .expect("table bytes");
    author
        .vault
        .apply_document_update(tables, "table-edit", &table_bytes, "local")
        .expect("table save");
    for (index, replica) in replicas.iter().enumerate() {
        replica
            .vault
            .apply_document_update(
                tables,
                &format!("table-base-{index}"),
                &table_bytes,
                "local",
            )
            .expect("replica table base");
    }

    // Publish a common base, then let every device concurrently perform a random
    // merge/split and row/column insertion/deletion sequence on the same table.
    let mut operations = vec![0, 1, 2, 3, 4, 5, 6, 7];
    operations.extend(operation_codes.into_iter().take(4));
    if operations.len() == 8 {
        operations.push(random.step() as u8);
    }
    for (device_index, device) in std::iter::once(&*author).chain(replicas.iter()).enumerate() {
        edit_table(device, device_index, &operations);
    }
    // Randomly interleave partitions and sync rounds. Every round can take a
    // different route through VPS or Koofr and can replay an already delivered
    // batch, which exercises cursor monotonicity and idempotent application.
    let rounds = schedule_codes.len().clamp(3, 4);
    for round in 0..rounds {
        vps.online = !schedule_codes.get(round).is_some_and(|code| code & 1 == 1);
        vps.reverse = schedule_codes.get(round).is_some_and(|code| code & 2 == 2);
        vps.replay = schedule_codes.get(round).is_some_and(|code| code & 4 == 4);
        for (index, device) in std::iter::once(&mut *author)
            .chain(replicas.iter_mut())
            .enumerate()
        {
            let code = schedule_codes.get(round).copied().unwrap_or(0);
            device.koofr.client_mut().offline = (code ^ u8::try_from(index).unwrap_or(0)) & 8 != 0;
            let _ = device.sync(&mut vps, 10_055_000 + i64::try_from(round).unwrap_or(0));
            device.koofr.client_mut().offline = false;
        }
    }
    for id in &bulk_pages {
        author
            .vault
            .soft_delete_page(id, 10_100_000)
            .expect("bulk delete");
    }
    let alert = author
        .vault
        .list_bulk_delete_alerts()
        .expect("alerts")
        .into_iter()
        .find(|alert| alert.deleted_pages == 20)
        .expect("bulk threshold");
    author
        .vault
        .undo_bulk_delete_alert(&alert.alert_id)
        .expect("bulk delete undo");

    // VPS outage, partial upload, stranded temporary file, failed read and delayed listing.
    vps.online = false;
    author.koofr.client_mut().truncate_next_upload = true;
    let report = author.sync(&mut vps, 10_110_000);
    prop_assert!(report.koofr.is_some_and(|health| !health.healthy));
    author.koofr.client_mut().interrupt_next_move = true;
    author.sync(&mut vps, 10_120_000);
    author.reopen();
    author.sync(&mut vps, 10_130_000);
    for (index, device) in replicas.iter_mut().enumerate() {
        device.koofr.client_mut().offline = index == 1;
        device.koofr.client_mut().hide_first_remote_segment = true;
        device.koofr.client_mut().corrupt_next_read = true;
        device.sync(&mut vps, 10_140_000);
        let client = device.koofr.client_mut();
        client.offline = false;
        client.hide_first_remote_segment = false;
        client.corrupt_next_read = false;
    }
    for _ in 0..2 {
        author.sync(&mut vps, 10_150_000);
        for device in replicas.iter_mut() {
            device.sync(&mut vps, 10_150_000);
        }
    }
    prop_assert!(replicas
        .iter()
        .all(|device| device.vault.list_trash().is_ok_and(|pages| pages
            .iter()
            .any(|page| page.doc_id == peer && page.edited_after_delete))));

    let mut server_dav =
        KoofrWebDavTransport::new(dav.session("server"), "sim", "server").expect("VPS bridge");
    prop_assert!(bridge_koofr(&server_dir, &mut server_dav).expect("bidirectional bridge") > 0);
    prop_assert_eq!(
        bridge_koofr(&server_dir, &mut server_dav).expect("idempotent bridge"),
        0
    );
    vps.online = true;
    author.sync(&mut vps, 10_160_000);
    for device in replicas.iter_mut() {
        device.sync(&mut vps, 10_160_000);
    }
    vps.reverse = false;
    vps.replay = false;
    for round in 0..1 {
        author.sync(&mut vps, 10_161_000 + i64::from(round));
        for device in replicas.iter_mut() {
            device.sync(&mut vps, 10_161_000 + i64::from(round));
        }
    }

    let mut normalized_ast = None;
    for device in std::iter::once(&*author).chain(replicas.iter()) {
        let mut ast = extract_document_ast(&device.doc(tables));
        let Some(table) = ast.children.first_mut() else {
            return Err(TestCaseError::fail("table root missing after convergence"));
        };
        for _ in 0..2 {
            let before = table.clone();
            normalize_table(table, width);
            if *table == before {
                break;
            }
        }
        prop_assert!(ast.children.first().and_then(table_map).is_some());
        if let Some(expected) = &normalized_ast {
            prop_assert_eq!(expected, &ast);
        } else {
            normalized_ast = Some(ast);
        }
    }

    let expected_tree = tree(author);
    let expected_docs = expected_tree
        .keys()
        .map(|id| (id.clone(), author.doc(id).get_deep_value()))
        .collect::<BTreeMap<_, _>>();
    let expected_workspace = author.doc("workspace").get_deep_value();
    let body = author.vault.document_plain_text(peer).expect("merged text");
    prop_assert!(intent.iter().all(|token| body.matches(token).count() == 1));
    prop_assert!(bulk_pages
        .iter()
        .all(|id| expected_tree.get(id).is_some_and(|entry| entry.2.is_none())));
    prop_assert!(pages.iter().all(|id| expected_tree.contains_key(*id)));
    for id in expected_tree.keys() {
        let mut visited = BTreeSet::new();
        let mut at = Some(id.as_str());
        while let Some(id) = at {
            prop_assert!(visited.insert(id), "cycle in page tree");
            prop_assert!(expected_tree.contains_key(id), "orphan page");
            at = expected_tree.get(id).and_then(|page| page.0.as_deref());
        }
    }

    vps.replay = true;
    for device in std::iter::once(author).chain(replicas.iter_mut()) {
        prop_assert_eq!(tree(device), expected_tree.clone());
        prop_assert_eq!(
            device.doc("workspace").get_deep_value(),
            expected_workspace.clone()
        );
        for (id, expected) in &expected_docs {
            prop_assert_eq!(&device.doc(id).get_deep_value(), expected);
        }
        let received = extract_document_ast(&device.doc(future));
        let received_raw = received
            .children
            .first()
            .and_then(|node| node.attrs.get("raw"))
            .and_then(Value::as_str);
        prop_assert_eq!(received_raw.map(str::as_bytes), Some(raw.as_bytes()));
        prop_assert_eq!(
            device
                .vault
                .get_blob(&device.blobs, &blob.sha256)
                .expect("synced CAS"),
            raw.as_bytes()
        );
        let mut received_table = extract_document_ast(&device.doc(tables));
        if let Some(table) = received_table.children.first_mut() {
            for _ in 0..2 {
                let before = table.clone();
                normalize_table(table, width);
                if *table == before {
                    break;
                }
            }
        }
        prop_assert!(received_table
            .children
            .first()
            .and_then(table_map)
            .is_some());
        let hashes = projection(device);
        let snapshots = expected_tree
            .keys()
            .chain(std::iter::once(&String::from("workspace")))
            .map(|id| {
                (
                    id.clone(),
                    device.vault.load_document_state(id).expect("snapshot"),
                )
            })
            .collect::<BTreeMap<_, _>>();
        let report = device.sync(&mut vps, 10_170_000);
        prop_assert_eq!(report.pushed, 0);
        prop_assert_eq!(report.pulled, 0);
        prop_assert_eq!(projection(device), hashes.clone());
        prop_assert_eq!(tree(device), expected_tree.clone());
        for (id, state) in snapshots {
            prop_assert_eq!(
                device
                    .vault
                    .load_document_state(&id)
                    .expect("replayed snapshot"),
                state
            );
        }
        let integrity: String = Connection::open(&device.path)
            .expect("integrity connection")
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .expect("integrity");
        prop_assert_eq!(integrity, "ok");
        device
            .vault
            .rebuild_projections()
            .expect("rebuild projections");
        prop_assert_eq!(projection(device), hashes);
    }
    prop_assert_eq!(dav.unauthorized_writes(), 0);
    Ok(())
}

fn run_shard(shard: u32) {
    use proptest::test_runner::{RngSeed, TestRunner};
    const SHARDS: u32 = 4;
    let total = std::env::var("PROPTEST_CASES")
        .ok()
        .and_then(|cases| cases.parse::<u32>().ok())
        .unwrap_or(64);
    let cases = total / SHARDS + u32::from(shard < total % SHARDS);
    if cases == 0 {
        return;
    }
    let path = match shard {
        0 => concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/proptest-regressions/f012_fuzz.txt"
        ),
        1 => concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/proptest-regressions/f012_fuzz-1.txt"
        ),
        2 => concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/proptest-regressions/f012_fuzz-2.txt"
        ),
        _ => concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/proptest-regressions/f012_fuzz-3.txt"
        ),
    };
    let mut runner = TestRunner::new(ProptestConfig {
        cases,
        rng_seed: RngSeed::Fixed(0x125A_2026 + u64::from(shard)),
        failure_persistence: Some(Box::new(FileFailurePersistence::Direct(path))),
        ..ProptestConfig::default()
    });
    runner
        .run(
            &(
                any::<u64>(),
                3_usize..=5,
                prop::collection::vec(any::<u8>(), 4..=6),
                prop::collection::vec(any::<u8>(), 3..=5),
            ),
            |(seed, count, operations, schedule)| simulate(seed, count, operations, schedule),
        )
        .expect("all sync invariants");
}

// AC-012-05
#[test]
fn ac_012_05_multidevice_dual_channel_invariants() {
    run_shard(0);
}

#[test]
fn ac_012_05_multidevice_shard_1() {
    run_shard(1);
}

#[test]
fn ac_012_05_multidevice_shard_2() {
    run_shard(2);
}

#[test]
fn ac_012_05_multidevice_shard_3() {
    run_shard(3);
}
