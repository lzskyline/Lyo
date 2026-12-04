pub(super) fn perf_budget(base: f64) -> f64 {
    let scale = match std::env::var("LYO_PERF_BUDGET_SCALE") {
        Ok(value) => parse_perf_budget_scale(&value),
        Err(std::env::VarError::NotPresent) => Some(1.0),
        Err(std::env::VarError::NotUnicode(_)) => None,
    };
    #[allow(clippy::expect_used)]
    let scale = scale.expect("LYO_PERF_BUDGET_SCALE must be a finite number >= 1");
    (base * scale).min(f64::MAX)
}

pub(super) fn parse_perf_budget_scale(value: &str) -> Option<f64> {
    value
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|scale| scale.is_finite() && *scale >= 1.0)
}
