#!/usr/bin/env bash
# A fixture for tools/lint/shell-syntax-fails.ts: the `if` is never closed, so
# `bash -n` fails on it.
if true; then
  echo "never closed"
