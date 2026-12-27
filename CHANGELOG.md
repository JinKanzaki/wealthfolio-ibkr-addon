# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- Dividends paid through IBKR dividend-right instruments (scrip/DRIP elections, e.g.
  Unilever's `UNVB.2RTS` / `UNVB.2DRT`) were silently dropped: their description reads
  "EXPIRE DIVIDEND RIGHT" instead of "CASH DIVIDEND", and they carry a temporary rights
  ISIN. They are now recognised by the statement's "Dividends" type and attributed to the
  real share via IBKR's UnderlyingSymbol.
- Dividend rights that cannot be attributed are reported as conversion errors instead of
  being dropped; the server sync exits with status 1 so the failed run is visible.

### Added
- Server sync remembers share identities between runs (`SYNC_STATE_FILE`), so dividend
  rights still resolve after the share's own rows leave the rolling Flex period.

## [1.0.0] - 2025-01-19

### Added
- Multi-file CSV import support
- Flex Query API integration for automatic transaction fetching
- Auto-fetch on portfolio update feature
- Multiple Flex Query configuration support
- Automatic currency detection and multi-currency account creation
- ISIN-based ticker resolution to Yahoo Finance symbols
- FX conversion splitting into withdrawal/deposit pairs
- Smart deduplication between CSV and Flex Query imports
- Settings page for managing Flex Query configurations
- Secure credential storage using system keyring
- Transaction type support (trades, dividends, fees, deposits, withdrawals, transfers)
- Account reuse detection
