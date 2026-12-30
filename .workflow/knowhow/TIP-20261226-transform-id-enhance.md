---
id: "TIP-20261226-transform-id-enhance"
title: "增强提示词按钮重复：两个内置插件都声明 transform id enhance"
keywords: ["增强提示词", "重复按钮", "prompt enhancement", "pi.prompt-enhancement", "pi.official-enhancements", "ComposerToolbar", "transform enhance", "registry.json", "preinstalled-state.json", "resources/plugins", "enabledByDefault", "插件残留"]
status: active
created: 2026-12-26
source: pi-desktop
---

症状：智能模式下工具栏出现两个「增强提示词」按钮，看着像本地插件没清干净。成因：随包发布的旧插件 apps/desktop/resources/plugins/pi.prompt-enhancement（manifest transform id=enhance、title=增强提示词、缺 enabledByDefault）与后继者 pi.official-enhancements（同样的 transform id=enhance 与同样标题、enabledByDefault=true）各贡献一个按钮；crates/host-core/src/plugins/registry.rs 在缺 enabledByDefault 时默认 enabled=true，两个都启用；apps/desktop/src/features/chat/composer/ComposerToolbar.tsx 用 pluginId/transform.id 作 key，同 id 不同 plugin 不合并，于是并排两个。electron/main/plugin-prompt-enhancement-migration.ts 只迁移设置，从不禁用或卸载旧插件。要点：内置插件从 apps/desktop/resources/plugins/<id> 整体拷到 userData 的 plugins 目录（electron-builder 的 extraResources 只列 playwright 与 visual-agent），所以 data/plugins/installed 为空是正常的，不能据此判定没有插件残留。插件启用/预装状态在 data/plugins/registry.json 与 data/plugins/preinstalled-state.json，不在 pi.sqlite（库内该 id 的命中全是聊天正文，65 张表无插件状态表）；host-core 运行时会重写 registry.json，改它须先退出应用。修复点在内置插件清单（删旧插件或给它 enabledByDefault:false），不在 ComposerToolbar 去重。
