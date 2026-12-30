---
id: "TIP-20261227-checkout-main-origin-main-main"
title: "主 checkout 的本地 main 会混入其他代理的提交，推送前必须列 origin/main..main 清单"
keywords: ["共享主 checkout", "origin/main..main", "git:push", "本地 main 集成面", "多代理并发", "推送验证"]
status: active
created: 2026-12-27
source: pi-desktop
---

症状：在共享主 checkout 上 `git merge --no-ff` 自己的任务分支后，`origin/main..main` 比预期多出不是自己写的提交（其他代理已把各自任务分支合入本地 main）。成因：多个代理共用同一个主 checkout，本地 main 是共享的集成面。影响：`pnpm git:push` 推送的是整个本地 main，会把别人已落地但未向你说明的提交一起发布到 origin/main。做法：推送前先 `git log --oneline origin/main..main` 列出全部待推提交并向用户报告（尤其标出非本人的那些），获明确确认后再推；推后用 `git fetch origin main` 刷新跟踪引用，核对 `git rev-list --left-right --count origin/main...main` 为 `0 0`（git-proxy 推完不保证刷新本地 origin/main）。
