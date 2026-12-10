//! The run-time half of mutant schemata (Untch, 1993).
//!
//! `#[schemata_macro::mutate]` rewrites each mutable site of a function into a
//! call here. Every mutant is compiled into one build; `set_active` picks the
//! one to run (0 runs none).
//!
//! A site is either
//!
//! - eager (`site`, `site_checked`): both the original and the mutated value
//!   are computed, so a run with no mutant active records, per site, whether
//!   it was reached and whether the mutant would have changed the value there
//!   (weak mutation); `site_checked` computes the mutated value so that a
//!   panic in it (an overflow) counts as infection instead of stopping the
//!   run; or
//! - lazy (`choose`): for expressions with effects, only the chosen branch
//!   runs, so a run records only that the site was reached.
//!
//! Work budget: each site passed counts once per call (`begin_call` resets
//! it). Past the budget a site panics, which stops a mutant that loops.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// One mutant, as the macro describes it in a per-function table.
#[derive(Debug)]
pub struct Mutant {
    pub id: u64,
    pub function: &'static str,
    pub operator: &'static str,
    pub original: &'static str,
    pub replacement: &'static str,
}

/// `UNSET` until the first site or `set_active`: then `SCHEMATA_ACTIVE` from
/// the environment, or 0. Read lazily so that a binary that never calls
/// `set_active` (a crate's own tests) still runs the mutant it is given.
static ACTIVE: AtomicU64 = AtomicU64::new(UNSET);
const UNSET: u64 = u64::MAX;

fn active() -> u64 {
    let a = ACTIVE.load(Ordering::Relaxed);
    if a != UNSET {
        return a;
    }
    let from_env = std::env::var("SCHEMATA_ACTIVE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let _ = ACTIVE.compare_exchange(UNSET, from_env, Ordering::Relaxed, Ordering::Relaxed);
    ACTIVE.load(Ordering::Relaxed)
}
/// Per site: (reached, infected). A lazy site counts as infected.
static RECORD: Mutex<BTreeMap<u64, (bool, bool)>> = Mutex::new(BTreeMap::new());
static HITS: AtomicU64 = AtomicU64::new(0);
static MAX_HITS: AtomicU64 = AtomicU64::new(0);
static BUDGET: AtomicU64 = AtomicU64::new(0);
static EXCEEDED: AtomicBool = AtomicBool::new(false);

/// The mutant to run; 0 runs none.
pub fn set_active(id: u64) {
    ACTIVE.store(id, Ordering::Relaxed);
}

/// Sites a call may pass; 0 is no limit.
pub fn set_budget(n: u64) {
    BUDGET.store(n, Ordering::Relaxed);
}

pub fn begin_call() {
    HITS.store(0, Ordering::Relaxed);
}

pub fn end_call() {
    MAX_HITS.fetch_max(HITS.load(Ordering::Relaxed), Ordering::Relaxed);
}

/// Whether a call passed its budget.
pub fn exceeded() -> bool {
    EXCEEDED.load(Ordering::Relaxed)
}

fn pass(id: u64, infected: bool) -> bool {
    let hits = HITS.fetch_add(1, Ordering::Relaxed) + 1;
    let budget = BUDGET.load(Ordering::Relaxed);
    if budget != 0 && hits > budget {
        EXCEEDED.store(true, Ordering::Relaxed);
        panic!("schemata: work budget exceeded ({hits} > {budget})");
    }
    if active() == id {
        return true;
    }
    let mut record = RECORD.lock().unwrap_or_else(|e| e.into_inner());
    let entry = record.entry(id).or_insert((false, false));
    entry.0 = true;
    entry.1 |= infected;
    false
}

/// An eager site: the mutated value when `id` is active, else the original.
#[inline]
pub fn site<T: PartialEq>(id: u64, original: T, mutated: T) -> T {
    let infected = original != mutated;
    if pass(id, infected) {
        mutated
    } else {
        original
    }
}

/// An eager site whose mutated value may panic where the original does not
/// (an arithmetic mutant that overflows): with the mutant active, the mutated
/// value, panic and all; otherwise the original, and the mutated value is
/// computed only to record infection, a panic there counting as infected and
/// printing nothing. Without this, a run with no mutant active panicked in
/// code the original runs safely.
#[inline]
pub fn site_checked<T: PartialEq>(id: u64, original: T, mutated: impl FnOnce() -> T) -> T {
    if active() == id {
        if pass(id, true) {
            return mutated();
        }
        return original;
    }
    let infected = quietly(mutated).is_none_or(|m| m != original);
    pass(id, infected);
    original
}

std::thread_local! {
    static QUIET: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `f`, returning `None` when it panics, without the panic hook
/// printing the panic.
fn quietly<T>(f: impl FnOnce() -> T) -> Option<T> {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if !QUIET.with(std::cell::Cell::get) {
                previous(info);
            }
        }));
    });
    QUIET.with(|q| q.set(true));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok();
    QUIET.with(|q| q.set(false));
    result
}

/// A lazy site: whether to run the mutated branch.
#[inline]
pub fn choose(id: u64) -> bool {
    pass(id, true)
}

/// Per site: (id, reached, infected).
pub fn record() -> Vec<(u64, bool, bool)> {
    let record = RECORD.lock().unwrap_or_else(|e| e.into_inner());
    record.iter().map(|(id, (r, i))| (*id, *r, *i)).collect()
}

/// Per site: (id, reached, infected), since the last take; then clears it.
pub fn take_record() -> Vec<(u64, bool, bool)> {
    let mut record = RECORD.lock().unwrap_or_else(|e| e.into_inner());
    std::mem::take(&mut *record)
        .into_iter()
        .map(|(id, (r, i))| (id, r, i))
        .collect()
}

/// The most sites one call passed.
pub fn max_hits() -> u64 {
    MAX_HITS.load(Ordering::Relaxed)
}
