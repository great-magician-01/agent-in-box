# Changelog

## [0.9.0](https://github.com/great-magician-01/agent-in-box/compare/v0.8.0...v0.9.0) (2027-01-02)


### Features

* **ux:** make long turns visible, harden approvals and unify first-run flows ([577c60f](https://github.com/great-magician-01/agent-in-box/commit/577c60f8983c7c09a4e31bfec59d62831f75d595))
* **ux:** make long turns visible, harden approvals and unify first-run flows ([7009d48](https://github.com/great-magician-01/agent-in-box/commit/7009d48d380cfc7e36670cfe584ac389b56ad8e8))


### Bug Fixes

* **desktop:** check for updates through system networking ([862e1c4](https://github.com/great-magician-01/agent-in-box/commit/862e1c4b4da9980f2299d3aa5e075b878ca5dfe6))
* **desktop:** check for updates through system networking ([999d827](https://github.com/great-magician-01/agent-in-box/commit/999d827399e21a29e09ffa192f42acf4024e8d7c))

## [0.8.0](https://github.com/great-magician-01/agent-in-box/compare/v0.7.0...v0.8.0) (2027-01-01)


### Features

* **models:** discover provider model lists and allow HTTP base URLs ([0e31933](https://github.com/great-magician-01/agent-in-box/commit/0e319338d62c4ea37d711b23109d9dd4c6b7b572))
* **models:** discover provider model lists and allow HTTP base URLs ([40547d4](https://github.com/great-magician-01/agent-in-box/commit/40547d4e5c66ce8d78052f3a47719e3c6d664bc0))
* **router:** orchestrate execution, review results and reconcile offline work ([46378ef](https://github.com/great-magician-01/agent-in-box/commit/46378efa3ef35bc5e92920b1ace41cd8afdb5c7c))
* **router:** 加强任务编排、证据验收和离线决策恢复 ([2030719](https://github.com/great-magician-01/agent-in-box/commit/2030719b363135ea7778867051e89a6e61fbb12d))


### Bug Fixes

* **desktop:** drop the default menu from the cold start waiting window ([b36e4f2](https://github.com/great-magician-01/agent-in-box/commit/b36e4f2fc1846b32a0734b6f812a5a99ec90ce8b))
* **desktop:** stop killing the control plane during slow cold starts ([f5c495d](https://github.com/great-magician-01/agent-in-box/commit/f5c495d15f2e06e56ab76af024813988682b41b2))
* **desktop:** stop killing the control plane during slow cold starts ([aec81b7](https://github.com/great-magician-01/agent-in-box/commit/aec81b796fb5d1712d5fd13f3c26da391ca6071b))
* **execution:** streamline VM and SSH setup and prepare workers for user tasks ([b7523a5](https://github.com/great-magician-01/agent-in-box/commit/b7523a5d539003a5bf4a23599bbafe84e37efa12))
* **execution:** 简化本机虚拟机与 SSH 准备并自动启动任务 Worker ([87f8368](https://github.com/great-magician-01/agent-in-box/commit/87f836890ed712f52157f330cceb808cbef7552b))
* **models:** simplify first-run setup and validate model drafts before saving ([d307866](https://github.com/great-magician-01/agent-in-box/commit/d30786646c67f2f2eaa560ff39903da71f5f7b3a))
* **models:** 简化首次模型配置，支持验证后保存和跳过设置 ([fcb91cc](https://github.com/great-magician-01/agent-in-box/commit/fcb91ccd4e29c50752937f7b6e551786bda85798))
* **router:** handle Pi spawn failures and isolate task follow-up smoke tests ([515acff](https://github.com/great-magician-01/agent-in-box/commit/515acff0b3844b229a02ba9640aabfb570cd90d9))
* **smoke:** read nested Worker status when awaiting SSH task completion ([88b74f3](https://github.com/great-magician-01/agent-in-box/commit/88b74f3f57a779549158a7ad9082a87cbe4d4d1f))
* **workers:** leave VM scheduling to the resource manager to avoid reconciliation races ([23fef57](https://github.com/great-magician-01/agent-in-box/commit/23fef57af7454cf7c40f4c7c0954c28b4849450a))

## [0.7.0](https://github.com/great-magician-01/agent-in-box/compare/v0.6.0...v0.7.0) (2027-01-01)


### Features

* **desktop:** auto-update installed app from GitHub Releases ([91afa9a](https://github.com/great-magician-01/agent-in-box/commit/91afa9a760186e7420ebc0f3fdf2ca3d37d58d56))
* **desktop:** auto-update installed app from GitHub Releases ([d2bd286](https://github.com/great-magician-01/agent-in-box/commit/d2bd286cd9795502a4b32cc82726fd501a26d039))
* **models:** unify provider and API key settings and propagate Pi model limits ([e546410](https://github.com/great-magician-01/agent-in-box/commit/e546410df1c5e5b227cb0fcf285b1a3585dc4446))
* **models:** 按 Pi 配置统一服务商、API Key 与模型参数设置 ([55fbdd7](https://github.com/great-magician-01/agent-in-box/commit/55fbdd75811359aa9106eb7cf5fa646f2ab200a0))


### Bug Fixes

* **desktop:** use system networking for QEMU downloads and report failures ([3b861fc](https://github.com/great-magician-01/agent-in-box/commit/3b861fcf0fba8b3dce41599fb97bb32ea9ecf0fa))
* **desktop:** 修复 QEMU 下载的系统证书兼容性和误导性报错 ([5a3a972](https://github.com/great-magician-01/agent-in-box/commit/5a3a9722c732e38e78fa9c0e89377d2106bf7e94))
* **packaging:** include model limits in the Worker runtime ([16311d1](https://github.com/great-magician-01/agent-in-box/commit/16311d186cb7cbf19f271f6989ef5c3395281390))
* **web:** prevent VM list empty state from overlapping detail pane ([5338fe0](https://github.com/great-magician-01/agent-in-box/commit/5338fe00b31f944d87987860d1904a1f9fd826c7))
* **web:** 修复虚拟机左栏空状态被镜像库卡片遮挡 ([45cea17](https://github.com/great-magician-01/agent-in-box/commit/45cea178c856e9abad276e2eb523e03a4b5e45fd))

## [0.6.0](https://github.com/great-magician-01/agent-in-box/compare/v0.5.0...v0.6.0) (2027-01-01)


### Features

* **ssh:** support remote hosts as first-class execution targets ([600a05a](https://github.com/great-magician-01/agent-in-box/commit/600a05ab82fbe1f77c6d82585e93fb150297ffd4))
* **ssh:** support remote hosts as first-class execution targets ([556d0c1](https://github.com/great-magician-01/agent-in-box/commit/556d0c125c94be4f2d32786df7839d6e2dd73f83))
* support agent profiles, offline workers and router acceptance ([cba9181](https://github.com/great-magician-01/agent-in-box/commit/cba918110e17d12e4933561b0a875da7460739fb))
* support agent profiles, offline workers and router acceptance ([c7fb910](https://github.com/great-magician-01/agent-in-box/commit/c7fb910e21ea5208ce69fd1df8860ce89d20e0f2))


### Bug Fixes

* **agent-runtime:** align verify-evidence test realpath with native resolver ([799bc82](https://github.com/great-magician-01/agent-in-box/commit/799bc82a6289be362544afa533bb172be97cf6ac))
* **control-plane:** make credential bridge and SSH tool probe tests pass on Linux ([d7abc50](https://github.com/great-magician-01/agent-in-box/commit/d7abc509301c8894b7982184bd69cebdb325e5d8))
* **control-plane:** raise vitest timeouts for integration-style suites ([df851de](https://github.com/great-magician-01/agent-in-box/commit/df851defa5a3b72ffcd327da1bf1cbea60d993cd))
* **packaging:** replace corepack symlink in remote Worker runtime ([ac2f2ab](https://github.com/great-magician-01/agent-in-box/commit/ac2f2abbbddab6ac7b2417c58b8416435a5d313f))

## [0.5.0](https://github.com/great-magician-01/agent-in-box/compare/v0.4.0...v0.5.0) (2026-12-30)


### Features

* **replay:** add read-only task replay timeline and offline export ([152e6fc](https://github.com/great-magician-01/agent-in-box/commit/152e6fcba030a633ff908ac18f9150833d0db9b8))
* **scheduling:** 定时任务规则、时区、错过策略与执行历史 ([921eb49](https://github.com/great-magician-01/agent-in-box/commit/921eb494d0ec8dbf86cb61b5b8b0e228e2583bef))


### Bug Fixes

* **protocol:** remove duplicate replay export ([7ce3e1d](https://github.com/great-magician-01/agent-in-box/commit/7ce3e1d61264b6dcb92863d7ad060b2d32166ded))

## [0.4.0](https://github.com/great-magician-01/agent-in-box/compare/v0.3.2...v0.4.0) (2026-12-29)


### Features

* **analytics:** add model usage analytics across dimensions ([e616398](https://github.com/great-magician-01/agent-in-box/commit/e616398ca0bb8b4cf10129d5ffdfcb851e88b0ba))
* **analytics:** add model usage analytics across dimensions ([7393eca](https://github.com/great-magician-01/agent-in-box/commit/7393eca1d24867b751831a9ce1b0cf9797d7311c))
* complete task attachment and artifact exchange ([797a0e0](https://github.com/great-magician-01/agent-in-box/commit/797a0e01403ff3ccbc26521c2f5bb728b2064e02))
* complete task attachment and artifact exchange ([42bf1c6](https://github.com/great-magician-01/agent-in-box/commit/42bf1c620b23237bf357ab0096b26f183c7b8a2f))
* **persistence:** unify data retention with configurable windows and space reclamation ([3755ba1](https://github.com/great-magician-01/agent-in-box/commit/3755ba1b8e3e92abd1040096e97d102c4745f86c))


### Bug Fixes

* address review feedback on cache freshness and notification retries ([5bf4948](https://github.com/great-magician-01/agent-in-box/commit/5bf4948b6941cf78a68da15d2e20d97aa1a059f4))
* harden task file exchange permissions and delivery ([6ee9b9d](https://github.com/great-magician-01/agent-in-box/commit/6ee9b9d4e1b9c1fbbae7f13c177c45deafcfefe5))
* harden task file exchange retries and storage cleanup ([da4ca84](https://github.com/great-magician-01/agent-in-box/commit/da4ca843f6bbc01469b7e1e653d4cebb6958c908))
* **inbox:** wait for write stream close before deleting partial uploads ([041b249](https://github.com/great-magician-01/agent-in-box/commit/041b24992098d498fad412ee748229306dfdb340))
* **retention:** move heavy maintenance after listen and harden pruning ([f273412](https://github.com/great-magician-01/agent-in-box/commit/f273412a90a3b93bb4e73431c701f32b70674b58))
* **web:** bypass host cache on explicit runtime refresh ([41fe41e](https://github.com/great-magician-01/agent-in-box/commit/41fe41e9b425b6a73b04afec0871259559dc5fb6))


### Performance Improvements

* **guest-agent:** encode screenshots with BestSpeed by default ([913c972](https://github.com/great-magician-01/agent-in-box/commit/913c972b690f30cbb9bcff8efa22eeb9cf0b7053))
* **runtime:** reduce idle work and stabilize background loops ([d228cea](https://github.com/great-magician-01/agent-in-box/commit/d228cea411e79b4c7cc1340fec133b46d217b6e2))
* **runtime:** reduce idle work and stabilize background loops ([03e5dcf](https://github.com/great-magician-01/agent-in-box/commit/03e5dcfd2af0377271b93369b70719ffa1d9d6f8))
* 统一数据保留与空间回收，拆分 8 个巨型文件 ([e80e29f](https://github.com/great-magician-01/agent-in-box/commit/e80e29fe9d62723ab55032ff37f708e01795ef53))

## [0.3.2](https://github.com/great-magician-01/agent-in-box/compare/v0.3.1...v0.3.2) (2026-12-28)


### Bug Fixes

* **desktop:** avoid failing installer smoke on locked temp cleanup ([9492337](https://github.com/great-magician-01/agent-in-box/commit/9492337dc59be14799d4de624c77e71e56c7d9ed))
* **desktop:** avoid failing installer smoke on locked temp cleanup ([c7a1f06](https://github.com/great-magician-01/agent-in-box/commit/c7a1f0696992bf3afe4850c7a9a2b170fa05b5a0))

## [0.3.1](https://github.com/great-magician-01/agent-in-box/compare/v0.3.0...v0.3.1) (2026-12-28)


### Bug Fixes

* **desktop:** align release smoke wizard assertion and QEMU pin ([cee4936](https://github.com/great-magician-01/agent-in-box/commit/cee4936ced0be134c145ef0677f1a089afe4f6b7))
* **desktop:** align release smoke wizard assertion and QEMU pin ([ac138c1](https://github.com/great-magician-01/agent-in-box/commit/ac138c12ee9232a81c48c73a66a4973a56090f21))

## [0.3.0](https://github.com/great-magician-01/agent-in-box/compare/v0.2.0...v0.3.0) (2026-12-28)


### Features

* apply the project-wide optimization review ([d714545](https://github.com/great-magician-01/agent-in-box/commit/d714545da581703d1ce69fda4bb5ce1a0e2407b7))
* **control-plane:** read-only snapshots, batched reconciliation and retention ([0de23f8](https://github.com/great-magician-01/agent-in-box/commit/0de23f88900dff86a9fe2f906a2c0c66399229c9))
* **desktop:** keep verified downloads and prune update artifacts ([dea262a](https://github.com/great-magician-01/agent-in-box/commit/dea262abfe09ef33b4488868f8a64cfc552f94cd))
* **go:** harden VM lifecycle crash windows and guest agent timeouts ([bf09113](https://github.com/great-magician-01/agent-in-box/commit/bf0911347383e768685dbe662355c1af1bb91674))
* **web:** debounce invalidations, page traces lazily and guard polling ([a52a8df](https://github.com/great-magician-01/agent-in-box/commit/a52a8df696d367b0fb9910b77a9a083969c364b1))


### Bug Fixes

* **ci:** wait for tag commit CI before release assets ([1d52a77](https://github.com/great-magician-01/agent-in-box/commit/1d52a77f78852427520edb3a0a6666d0e8323510))
* **ci:** wait for tag commit CI before release assets ([371d499](https://github.com/great-magician-01/agent-in-box/commit/371d499d07cbe9323a58456050240dc55429f36b))


### Performance Improvements

* bound long-running resource and memory growth ([62dde18](https://github.com/great-magician-01/agent-in-box/commit/62dde1864870e859c446c75d60f0ecc4dd77b8a0))
* bound long-running resource and memory growth ([ddd2082](https://github.com/great-magician-01/agent-in-box/commit/ddd2082d229b29a941762ae6ea9ecd95d48a3749))

## [0.2.0](https://github.com/great-magician-01/agent-in-box/compare/v0.1.3...v0.2.0) (2026-12-04)


### Features

* **web:** apply the UI redesign to the production frontend ([99f7420](https://github.com/great-magician-01/agent-in-box/commit/99f742033d4d327066ecd92ec55a3bc41046799b))
* **web:** apply the UI redesign to the production frontend ([2785a9e](https://github.com/great-magician-01/agent-in-box/commit/2785a9e8f95a1b500ccf98474cf2ac2e35bbe957))

## [0.1.3](https://github.com/great-magician-01/agent-in-box/compare/v0.1.2...v0.1.3) (2026-11-29)


### Bug Fixes

* **desktop:** verify update database backups ([a50ce71](https://github.com/great-magician-01/agent-in-box/commit/a50ce71154ca16b3ee51aa676d40474b9dccb774))
* **desktop:** verify update database backups ([499cc2b](https://github.com/great-magician-01/agent-in-box/commit/499cc2b0a0d184043b5f0912630184c7fda4a5f6))

## [0.1.2](https://github.com/great-magician-01/agent-in-box/compare/v0.1.1...v0.1.2) (2026-11-29)


### Bug Fixes

* harden execution fencing, recovery, and security boundaries ([36a7971](https://github.com/great-magician-01/agent-in-box/commit/36a7971afab4d8fe513890c47191d38bbd94ae86))

## [0.1.1](https://github.com/great-magician-01/agent-in-box/compare/v0.1.0...v0.1.1) (2026-11-28)


### Bug Fixes

* fence execution generations and harden release trust chain ([e9afe4d](https://github.com/great-magician-01/agent-in-box/commit/e9afe4dce853b40e1d05feb2bbc79e84ecc21982))
* 执行代际围栏与发布可信链全面加固 ([b1d1573](https://github.com/great-magician-01/agent-in-box/commit/b1d15736a4748af9809f60ebe4a8404efc5dff1a))
