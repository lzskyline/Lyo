mod support;

use lyo_core::export::{
    export_pdf_with_tables, PdfDocumentData, PdfSection, PdfTable, PdfTableCell, PdfTableRow,
};
use lyo_core::search::{CjkSearchIndex, TokenizerMode};
use support::perf_budget;

#[test]
// AC-002-03: JSON-backed Typst export, injection safety, valid PDF, and timing.
fn ac_002_03_typst_json_pdf_export_is_safe_and_fast() {
    let budget_ms = perf_budget(1_500.0);
    let data = PdfDocumentData {
        title: "中文导出验证".to_owned(),
        subtitle: "#panic(\"inject\") = fake #let x = 1 *bold*".to_owned(),
        status: "通过".to_owned(),
        sections: vec![
            PdfSection {
                heading: "一级标题：合并单元格与矢量图".to_owned(),
                body: "中文混排内容。".repeat(1_000),
            },
            PdfSection {
                heading: "二级标题：恶意载荷原样保留".to_owned(),
                body: format!(
                    "{} #panic(\"inject\") = fake #let x = 1",
                    "中文混排内容。".repeat(300)
                ),
            },
        ],
    };
    let tables = [PdfTable {
        rows: vec![
            PdfTableRow {
                cells: vec![PdfTableCell {
                    text: "跨两列".to_owned(),
                    colspan: 2,
                    rowspan: 1,
                }],
            },
            PdfTableRow {
                cells: vec![
                    PdfTableCell {
                        text: "跨两行".to_owned(),
                        colspan: 1,
                        rowspan: 2,
                    },
                    PdfTableCell {
                        text: "内容".to_owned(),
                        colspan: 1,
                        rowspan: 1,
                    },
                ],
            },
        ],
    }];
    let result = export_pdf_with_tables(&data, &tables);
    assert!(result.is_ok());
    if let Ok(report) = result {
        assert!(report.pdf.starts_with(b"%PDF-"));
        assert!(report.pdf.windows(4).any(|window| window == b"xref"));
        assert!(report.pdf.windows(9).any(|window| window == b"/Outlines"));
        assert!(report
            .pdf
            .windows(15)
            .any(|window| window == b"/Type /Outlines"));
        assert!(
            report.elapsed_ms <= budget_ms,
            "Typst compile {:.3} ms exceeds {budget_ms:.3} ms",
            report.elapsed_ms
        );
        println!(
            "metric typst_compile_ms={:.3} pdf_bytes={}",
            report.elapsed_ms,
            report.pdf.len()
        );
    }
}

#[test]
// AC-002-04: bundled SQLite FTS5 fallback, CJK recall, original snippets, and p95.
fn ac_002_04_cjk_search_fallback_has_full_short_query_recall() {
    let budget_ms = perf_budget(30.0);
    let setup = CjkSearchIndex::in_memory();
    assert!(setup.is_ok());
    let Ok(mut index) = setup else {
        return;
    };
    assert_eq!(index.tokenizer_mode(), TokenizerMode::TrigramFallback);
    assert!(index
        .fallback_reason()
        .contains("no safe tokenizer-registration"));
    for id in 0..10_000_i64 {
        let body = format!("第{id}篇文档包含中文搜索词和唯一片段{id} EnglishPrefix{id}");
        let indexed = index.index_document(id, &format!("文档{id}"), &body);
        assert!(indexed.is_ok());
    }
    assert_eq!(index.document_count().ok(), Some(10_000));
    let recall_cases = [
        ("中", 0_i64),
        ("中文", 0_i64),
        ("搜索词", 0_i64),
        ("片段9999", 9_999_i64),
        ("englishprefix9999", 9_999_i64),
    ];
    let mut recalled = 0_usize;
    for (query, expected_id) in recall_cases {
        let hits = index.search(query, 10);
        assert!(hits.is_ok());
        let contains_expected = hits
            .as_ref()
            .map(|items| items.iter().any(|hit| hit.id == expected_id))
            .unwrap_or(false);
        assert!(
            contains_expected,
            "query {query:?} missed document {expected_id}"
        );
        recalled += usize::from(contains_expected);
    }
    println!(
        "metric fts5_recall={}/{} ({:.1}%)",
        recalled,
        recall_cases.len(),
        (recalled as f64 / recall_cases.len() as f64) * 100.0
    );
    let snippet = index.search("中文", 1);
    assert_eq!(
        snippet
            .as_ref()
            .ok()
            .and_then(|items| items.first())
            .map(|hit| hit.snippet.contains("<b>中文</b>")),
        Some(true)
    );

    let mut samples = Vec::new();
    let queries = ["中", "中文", "搜索词", "片段9999", "englishprefix9999"];
    for sample_index in 0..50 {
        let query = queries
            .get(sample_index % queries.len())
            .copied()
            .unwrap_or("中文");
        if let Ok(milliseconds) = index.measure_query_ms(query, 10) {
            samples.push(milliseconds);
        }
    }
    samples.sort_by(f64::total_cmp);
    let p95 = samples
        .get(samples.len().saturating_mul(95) / 100)
        .copied()
        .unwrap_or(f64::INFINITY);
    println!(
        "metric fts5_docs={} fts5_queries={} fts5_p95_ms={:.3}",
        index.document_count().unwrap_or_default(),
        samples.len(),
        p95
    );
    assert!(
        p95 <= budget_ms,
        "FTS5 fallback p95 {p95:.3} ms exceeds {budget_ms:.3} ms"
    );
}
