//! Tiny, zero-dependency local Git merge-queue runner, worktree GC, and deployer.
#![forbid(unsafe_code)]

pub mod checks;
pub mod config;
pub mod deploy;
pub mod gc;
pub mod git;
pub mod json;
pub mod runner;
