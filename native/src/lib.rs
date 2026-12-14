//! Native Git-only SlipJay: the client (`slipjay-native`) and runner (`slipjay-native-runner`).
//!
//! This is the first proof of SJ-ARC-01. It works only in explicit disposable state roots and
//! with local remotes, never against live SlipJay state, and never runs jj.

pub mod cli;
pub mod client;
pub mod controller;
pub mod custody;
pub mod git;
pub mod isolation;
pub mod json;
pub mod runner;
pub mod sha256;
pub mod support;
