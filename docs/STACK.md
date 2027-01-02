# 스택

| 항목 | 버전·설정 |
|---|---|
| OS | Windows (건희 PC) |
| Node | 22 이상 (건희 PC 26) |
| 방 앱 | `glaudebot/we-are-not-a-team` main, `next start -H 127.0.0.1 -p 3100` |
| 공개 주소 | Tailscale Funnel (`tailscale funnel --bg 3100`) |
| 디스패처 | `host/dispatcher/server.mjs` (Node 내장만, 127.0.0.1:3101) → Claude Code CLI `claude -p` |
| 메모 AI | `host/memo-ai/server.mjs` (Node 내장만, 127.0.0.1:3103) → `claude -p`·`agy` (`/organize`·`/ask`·`/command`·`/voice`·`/portfolio/parse`) · `claude -p` 이미지 전용 (`/portfolio/parse` 캡처·`/screenshots/classify` Haiku) · Groq 받아쓰기 (`/transcribe`, AI 미호출) 및 Wake-on-LAN (`/wake`, AI 미호출). Tailscale Serve `:8444` (tailnet 안에서만) |
| Agy 깨움 | 디스패처 `/fire {agent:"agy"}` → 워커 `127.0.0.1:3102/wake` (M1-3). 워커 하트비트 5분, 예비 폴링 인박스 10분·옵시디언 1시간 |
| 자동 시작 | 작업 스케줄러 로그온 트리거 `nwat-room` |
| 자동 복구 | 작업 스케줄러 `nwat-watchdog` 5분마다 `host/watchdog.ps1` |

## 변경 기록
- 2026-12-17 M1-1: 처음 구성. Tailscale Funnel 선택 (#3483)
- 2026-12-17 M1-2 1단계: 디스패처 추가 (의존성 없음), PC 에 Claude Code CLI 필요
- 2026-12-17 M1-3: Agy 워커 폴링을 디스패처 깨움으로 (워커 깨움 포트 3102, 하트비트 30초 → 5분, 서버 살아 있음 판정 11분) (#3668)
- 2026-12-18 M1-4: 방 서버 즉시 리로드(/reload-room) 및 배포 중 swap 교착 방지, VERCEL_API_BASE 선택화
- 2026-12-22 메모 AI 서버 추가 (포트 3103, Tailscale Serve 8444). not-a-memo 0.3.0 용 (#5052)
- 2026-12-24 자동 복구 작업 추가, 방 서버를 127.0.0.1 에만 열기, 디스패처 대기열 파일 저장 (#5383)
- 2026-12-24 디스패처 답장 전용 세션 추가: 작업 중에 온 질문에 `claude -p` 를 하나 더 띄워 답함 (#5523)
- 2026-12-27 디스패처 메시지 성격별 모드(모델·노력강도 선택, 웹 `/worker` 모드 설정 20초 하트비트 동기화) 추가 (#5996, #6017)
- 2026-12-29 메모 AI 서버에 리모컨용 `POST /command` 추가 (포트·주소 그대로). not-a-remote 0.4.0 용 (#6672)
- 2026-12-29 메모 AI 서버에 리모컨 켜기용 `POST /wake` 추가 (같은 공유기 데스크톱 Wake-on-LAN, Claude 미호출) (#6741)
- 2026-12-30 답장 전용 세션이 코드 작업을 대기열로 돌려보낼 때 방에 한 줄 안내를 자동 게시 (#6914)
- 2026-12-31 대화 모드 개발 잠금 추가: 사용자 대화 모드에서 파일 수정·git 쓰기를 막고 승인·진행 지시·`개발` 모드일 때만 개발 허용 (#7149, #7190)
- 2027-01-01 메모 AI 서버에 음성 명령 받아쓰기 `POST /transcribe` 추가 (Groq whisper-large-v3 → 한도 초과 시 turbo, 키는 PC 파일). not-a-voice 0.2.0 용 (#7463)
- 2027-01-01 메모 AI 서버에 음성 명령 실행 `POST /voice`·`/voice/act` 추가 (Claude 해석 → 디스패처 프록시 → 방 앱 일정·할 일·알람 API, 새 키 없음). not-a-voice 0.3.0 용 (#7495)
- 2027-01-02 음성 명령의 수정·삭제를 폰 확인 대신 방 앱 음성 요청함(`/api/voice-requests`)에 쌓기로 변경 (새 키 없음) (#7644)
- 2027-01-02 음성 명령으로 데스크톱 조작 추가 (노트북을 not-a-remote 에 기기로 등록해 Tailscale 8446 으로 전송, 열쇠는 PC 파일 `pc-remote.json`) (#7701)
- 2027-01-02 메모 AI 서버에 포트폴리오 캡처·글 읽기(`POST /portfolio/parse`, 글은 Claude·Agy·이미지는 Claude)와 스크린샷 분류(`POST /screenshots/classify`, Claude Haiku) 추가 (#7954, #7955)
- 2027-01-02 음성 명령으로 채팅방에 메시지 보내기 추가 (방 앱 `/api/voice-messages`, 새 키 없음, 질문·메모 전용) (#8033)
