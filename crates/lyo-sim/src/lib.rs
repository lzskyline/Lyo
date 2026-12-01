pub struct Simulator {
    pub seed: u64,
}
impl Simulator {
    pub const fn new(seed: u64) -> Self {
        Self { seed }
    }
}
