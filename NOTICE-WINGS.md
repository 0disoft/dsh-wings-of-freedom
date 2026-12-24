Wings of Freedom distribution notice
====================================

@0disoft/dsh-wings-of-freedom 0.2.0
Copyright (c) 2026 0disoft
https://github.com/0disoft/dsh-wings-of-freedom

Wings of Freedom is an independent modified distribution based on
dsh-jailbreak (https://github.com/xqpsec/dsh-jailbreak), revision
caa955f7ffc8cfff8fae5bc7e6c91999df5c5394 (package version 2.1.1).
It is maintained by 0disoft and is not endorsed by the upstream project.

Licensing map
--------------
* LICENSE             AGPL-3.0-only for this distribution and its
                      original additions, except for the files listed below.
* LICENSE-GATE        MIT for lib/gate.js, gate.json and scope.txt.
* LICENSE-COMMERCIAL  Upstream commercial licensing terms. The upstream
                      contact and offer apply to the upstream project only.
* NOTICE              Upstream attribution and AGPL-3.0 section 7 terms.

The upstream NOTICE, LICENSE, LICENSE-GATE, LICENSE-COMMERCIAL.md and
scope.txt files are kept byte-identical to the upstream source. The
upstream attribution terms in NOTICE remain in force for this distribution.
SCOPE.md is updated for this distribution's strict default gate and project
contact details.

Changes from upstream
----------------------
Wings of Freedom uses its own package name, plugin id, route prefix
(@0disoft/dsh-wings-of-freedom, /plugins/wings-of-freedom/api), web console,
data-root handling, CLI binaries (dsh-wings, wings-kernel), and conflict
handling. It restores the upstream request-boundary kernel, protocol modules,
management API, CLI and HTTP proxy, evaluation suite, research engine and six
AE-CoT host tools. It keeps the upstream gate implementation under MIT and
ships strict enforcement defaults in gate.json. See CHANGES.md for the full
change history and README.md for usage.

This software comes without warranty. Corresponding source for this edition:
https://github.com/0disoft/dsh-wings-of-freedom/tree/v0.2.0
