# 스택

| 항목 | 버전·설정 |
|---|---|
| OS | Windows (건희 PC) |
| Node | 22 이상 (건희 PC 26) |
| 방 앱 | `glaudebot/we-are-not-a-team` main, `next start -p 3100` |
| 공개 주소 | Tailscale Funnel (`tailscale funnel --bg 3100`) |
| 디스패처 | `host/dispatcher/server.mjs` (Node 내장만, 127.0.0.1:3101) → Claude Code CLI `claude -p` |
| 자동 시작 | 작업 스케줄러 로그온 트리거 `nwat-room` |

## 변경 기록
- 2026-12-17 M1-1: 처음 구성. Tailscale Funnel 선택 (#3483)
- 2026-12-17 M1-2 1단계: 디스패처 추가 (의존성 없음), PC 에 Claude Code CLI 필요
