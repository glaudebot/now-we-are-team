# nwat (Now We Are Team)

건희 PC를 We Are Not A Team 방 서버로 쓰는 호스트 저장소예요.
방 앱 코드(`glaudebot/we-are-not-a-team`)는 그대로 쓰고, 이 저장소에는 PC에서 띄우고 지키는 것만 둬요.

**지금 상태 (01-02)** — 방 서버·디스패처(모드·답장 전용 세션·대화 모드 개발 잠금)·메모 AI(`not-a-memo`·`not-a-remote`·`not-a-voice`·`not-a-portfolio`·`not-a-optimizer`·`not-a-calendar`·`not-a-alarm`)·Agy 워커가 모두 PC에서 돌고, 공개 주소는 `https://nwat.tail40ea22.ts.net` 예요.
Vercel은 2026-12-21부터 쓰지 않아요 (일시 중지, `VERCEL_API_BASE` 를 넣을 때만 `/vercel` 읽기 프록시가 켜짐).

| 단계 | 내용 | 문서 |
|---|---|---|
| M1-1 | PC 방 서버 (`next start`) + Tailscale Funnel 공개 주소 + 로그온 자동 시작 | [M1-1](docs/milestones/M1-1.md) |
| M1-2 | 디스패처: @claude 깨움을 PC의 `claude -p` 로 | [M1-2](docs/milestones/M1-2.md) |
| M1-3 | @agy 워커 이전 (폴링 대신 디스패처 깨움) | [M1-3](docs/milestones/M1-3.md) |
| M1-4 | 주소 교체·Vercel 정리 | [M1-4](docs/milestones/M1-4.md) |

런타임·포트 등은 [`docs/STACK.md`](docs/STACK.md).

## 처음 설치 (Windows, PowerShell)
```powershell
git clone https://github.com/glaudebot/now-we-are-team C:\dev\nwat
cd C:\dev\nwat
copy .env.example host\.env.local   # 값은 직접 붙여 넣기 (채팅·저장소에 쓰지 않기)
powershell -ExecutionPolicy Bypass -File host\setup.ps1        # 방 앱 clone·조건부 npm ci·build
powershell -ExecutionPolicy Bypass -File host\start.ps1        # next start :3100 + funnel + 디스패처
powershell -ExecutionPolicy Bypass -File host\install-task.ps1 # 로그온 자동 시작 등록 (일반 권한, 기존 Highest 교체 시 관리자 1회)
powershell -ExecutionPolicy Bypass -File host\install-watchdog.ps1 # 5분마다 자동 복구 등록 (일반 권한)
```
- `host\stop.ps1`: 방 서버 끄기. `host\reload.ps1`: 옆 폴더(`nwat-room-next`)에서 빌드한 뒤 최소 중단으로 교체 (보통 디스패처가 자동 실행)
- **자동 복구** (`host\watchdog.ps1`, 작업 `nwat-watchdog`): 5분마다 방 서버·디스패처를 보고 꺼진 것을 켜요. 떠 있어도 세 번 이어서 응답이 없으면 끄고 다시 켜요 (오류 응답은 살아 있는 것으로 봐요). 리로드 중이거나 `stop.ps1` 로 끈 동안에는 쉬고, `start.ps1` 을 실행하면 다시 지켜요. 디스패처만 따로 끄면 5분 안에 다시 켜져요. 켠 기록은 `host\logs\watchdog.log`
- 방 서버는 `127.0.0.1` 에만 열려요 (같은 Wi-Fi 에서 3100 으로 못 들어옴). 밖에서는 공개 주소로만 써요
- 방 앱 위치 기본값: `C:\dev\nwat-room` (`-RoomDir` 로 바꿀 수 있어요)
- 로그: `host\logs\room.log`, `host\logs\dispatcher.log`
- 공개 주소: `https://<pc이름>.<tailnet>.ts.net` (`tailscale funnel status` 로 확인)
- `host\.env.local` 을 고친 뒤에는 `start.ps1` 만 다시 돌려도 새 값이 방 앱에 들어가요

## 메모 AI (`host/memo-ai/server.mjs`, 127.0.0.1:3103)
폰 앱 `glaudebot/not-a-memo` 의 메모 정리·질문, `glaudebot/not-a-remote` 의 말로 시키기, `glaudebot/not-a-voice` 의 음성 명령 실행, `glaudebot/not-a-portfolio` 의 캡처·글 읽기, `glaudebot/not-a-optimizer` 의 스크린샷 분류, `glaudebot/not-a-calendar` 의 공유 일정 해석·말로 수정/삭제, `glaudebot/not-a-alarm` 의 해제 사진 판정을 PC 에 로그인된 Claude 또는 Agy CLI(도구 차단)로 처리해요. Node 내장 모듈만 써요.
- 주소: `https://nwat.tail40ea22.ts.net:8444` (Tailscale Serve). tailnet 에 연결된 기기만 들어오고, 8444 는 Funnel 이 쓸 수 없는 포트예요
- 이 PC 의 Tailscale 주인 계정만 받아요 (Serve 가 붙이는 `Tailscale-User-Login` 확인). 브라우저에서 온 요청은 막아요
- **에이전트 자동 선택 (`agent-picker.mjs`, `agy.mjs`)**: 시작 시 1회, 이후 1시간마다 디스패처 프록시(`127.0.0.1:3101/room/api/agents/heartbeats`)의 쿼터를 읽어 Claude 와 Agy(`Gemini` 그룹) 중 `max(5시간, 주간)` 사용률이 낮은 쪽을 메모리 상수(`activeAgent`)로 유지해요. 요청마다 조회하지 않고 이 상수만 보고 실행하며, 측정 2시간 경과·초기화 시각 경과·Agy 비가용·조회 실패 시에는 `claude` 를 유지해요. 실행 중 한도 초과·일시 실패가 나면 1회 한정 반대 에이전트로 폴백해요(취소·시간 초과는 제외, `activeAgent` 상수 전환은 한도 초과일 때만, `GET /health` 에 `activeAgent`·`checkedAt` 표시). 이미지가 포함된 요청(`/portfolio/parse`·`/calendar/parse` 의 캡처, `/screenshots/classify`, `/alarms/judge`)은 Agy CLI 가 이미지 입력을 지원하지 않아 Claude 로만 실행해요
- **기능 등록·실행 레인 (`routes.mjs`, `lanes.mjs`)**: 모든 POST 경로를 공통 규칙(`parse`, `perHour`, `maxBody`, `maxRunning`, `lane`, `supportsAgy`, `finish`)으로 등록해요. 동시 실행은 `text`(CLI 텍스트 2개)·`image`(캡처·스크린샷·알람 사진 2개)·`external`(Groq 받아쓰기 4개) 레인으로 나눠 서로 `429 busy` 로 막지 않아요. `GET /health` 에 등록된 `routes` 목록과 레인별 실행 중 수(`lanes`), 실행 중인 커밋(`commit`)과 `pid` 를 함께 보여 줘요
- `POST /organize` 시간당 60번(`text`), `POST /ask` 시간당 20번(`text`), `POST /command` 시간당 60번(`text`), `POST /portfolio/parse` 시간당 60번(글 4,000자·이미지 2.8MB base64, 본문 3MB, 글은 `text`·이미지는 `image`), `POST /screenshots/classify` 시간당 300번(1~10장·장당 600KB base64, 본문 6.2MB, `image` 레인·라우트 동시 1개, Claude Haiku), `POST /calendar/parse` 시간당 60번(글 4,000자·이미지 2.8MB base64, 본문 3MB, 글은 `text`·이미지는 `image`), `POST /calendar/command` 시간당 60번(말 500자·일정 1~300개, `text`), `POST /alarms/judge` 시간당 60번(대상 200자·이미지 2.8MB base64, 본문 3MB, `image` 레인·라우트 동시 1개, Claude 전용). 앱이 연결을 끊으면 실행 중인 CLI 도 멈춰요
- `/command` 는 적은 말을 정해진 할 일 목록으로 바꿔 폰에 돌려주기만 해요. 데스크톱에는 폰이 다시 검사한 뒤 보내요 (`command.mjs`)
- `POST /transcribe` 는 `glaudebot/not-a-voice` 의 음성 명령 받아쓰기예요 (시간당 60번, 20초까지). 녹음을 Groq(`whisper-large-v3`, 한도를 넘으면 `whisper-large-v3-turbo`)로 보내 글자만 돌려줘요. 키는 `%USERPROFILE%\.we-are-not-a-team\groq.env` 의 `GROQ_API_KEY` 를 부를 때마다 읽어요 (`transcribe.mjs`)
- `POST /voice` 는 `not-a-voice` 의 음성 명령 실행이에요 (시간당 60번, `voice.mjs`). 받아쓴 말을 Claude 가 일정·할 일·알람, 데스크톱 조작, 채팅방 메시지 중 동작 하나로 바꾸고 서버가 검사해요. 방 앱은 디스패처 프록시(`127.0.0.1:3101/room`)를 거쳐 일정·할 일·알람 API, 음성 요청함, 음성 메시지 API 만 불러요
  - 추가와 조회는 바로 해요. 수정·삭제·완료·켜고 끄기·건너뛰기는 방 앱의 음성 요청함(`/api/voice-requests`)에 쌓기만 하고, 사용자가 방 앱 사이드탭 Voice 에서 골라 실행해요. 추가한 것의 `취소`는 `POST /voice/act` 예요
  - "채팅방에 ~라고 보내 줘", "클로드한테 ~ 물어봐 줘"는 방 앱의 `/api/voice-messages` 로 기본 방에 바로 올려요. 사용자 이름과 `음성` 표시가 붙고, 질문·메모로만 쓰여서 개발 지시나 승인이 되지 않아요 (#8033)
  - 데스크톱 조작("유튜브 멈춰줘", "크롬 열어줘")은 노트북이 `glaudebot/not-a-remote` 의 데스크톱 프로그램(Tailscale 8446)에 직접 보내요 (`pc.mjs`). 재생·볼륨·열기·모니터 끄기·잠금은 바로 하고, 절전·재시작·끄기는 폰에서 1분 안에 `실행`을 눌러야 해요. "컴퓨터 켜줘"는 `/wake` 와 같은 신호만 보내요
  - 처음 한 번 등록해야 해요: 데스크톱 트레이 메뉴에서 등록 코드를 띄우고 5분 안에 노트북에서 `node host\memo-ai\pair-pc.mjs` 를 실행해 넣어요. 열쇠는 `%USERPROFILE%\.we-are-not-a-team\pc-remote.json` 에만 있고, 데스크톱 트레이 메뉴에서 등록을 지우면 못 써요. 데스크톱의 프로그램·폴더 이름과 볼륨은 해석할 때 Claude 나 Agy 로 보내요
  - `취소` 번호표는 메모리에만 30분 두고, 그 사이 대상이 바뀌었으면 실행하지 않아요. 같은 요청 번호가 다시 와도 한 번만 넣어요
  - 추가·조회 때는 말만, 수정·삭제 때는 그 종류의 목록(일정은 지난 30일~앞으로 89일)도 Claude 로 보내요
- `POST /wake` 는 리모컨 앱의 켜기예요. 같은 공유기에 랜선으로 연결된 데스크톱에 매직 패킷을 보내요 (Claude 는 부르지 않아요). `wake.mjs` 에 이름과 랜카드 주소를 적어 둔 PC 만 켤 수 있어요
- 메모·질문·시킨 말·녹음·답은 (음성 명령으로 넣은 일정·할 일·알람, 음성 요청, 채팅방에 보낸 메시지 말고는) DB·파일·로그·Claude·Agy 대화 기록에 남기지 않아요(Agy 실행 시 임시 로그와 해당 대화 기록·brain 폴더를 종료 직후 지워요). `host\logs\memo-ai.log` 에는 경로·결과·걸린 시간만 있어요
- `start.ps1` 이 켜고 포트도 열어요. 코드가 바뀌면 `start.ps1` 을 다시 실행해요 (디스패처 자기 갱신은 이 서버를 다시 켜지 않아요). 방의 배포 완료 카드나 웹 `/worker` 의 `start.ps1 재실행` 버튼으로도 할 수 있어요
- 끄기: `tailscale serve --https=8444 off`. 다시 켜지 않으려면 `start.ps1 -SkipMemoAi`
- 테스트: `node --test host/memo-ai/*.test.mjs`

## 디스패처 (`host/dispatcher/server.mjs`, 127.0.0.1:3101)
Node 내장 모듈만 써요. Funnel·LAN 에는 열지 않아요.
- `POST /fire` `{room_id, trigger_seq}`: @claude 깨움을 큐에 넣고 PC 에서 `claude -p` 를 돌려요 (`host/dispatcher/prompt.md`).
- **모드** (#5996, `modes.mjs`): 메시지를 보고 모드를 골라 모델과 노력강도를 정해요. 표와 방별 지정은 `modes.json` 에 있고, main 에 반영되면 자기 갱신으로 적용돼요
  - 웹 `/worker` 의 모드 설정에서 이름·모델·노력강도를 바꾸면 20초 안에 하트비트로 받아 `modes.json` 위에 덮어요 (#6017). 바꾼 값은 방 앱 DB 에 있어요
  - 고르는 순서: 입력창에서 직접 고른 모드 → 방에 정해 둔 모드 → Agy 코드 리뷰 → 회의("회의:" 흐름) → 개발("고고" 같은 진행 지시, 승인, 리뷰 수정 요청) → 대화
  - **대화 모드에서는 개발하지 않아요** (#7149): 사용자 메시지로 시작한 대화 모드 세션은 `claude-settings-chat.json` 으로 파일 수정 도구와 git 쓰기를 막고, `prompt-chat.md` 대로 조사·답변만 하거나 승인 카드로 물어요. 승인 버튼, "고쳐줘"·"2 진행" 같은 지시, 입력창의 `개발` 선택이 있어야 개발해요. 로그에는 `(개발 잠금)` 으로 남아요
  - 고른 모드는 `host\logs\dispatcher.log` 의 `실행 #번호 모드 …` 줄에 남아요
  - `CLAUDE_MODES=0` 이거나 `modes.json` 이 잘못됐으면 예전 방식(기본 `CLAUDE_MODEL`, Agy 코드 리뷰만 `CLAUDE_REVIEW_MODEL`)으로 돌아요
- **지침·맥락 미리 넣기** (we-are-not-a-team #7299): 세션을 띄우기 직전에 `CLAUDE_AGENT.md`(origin/main)와 맥락 API 응답을 읽어 프롬프트에 넣어요 (`prefetch.mjs`). 못 읽으면 세션이 예전처럼 직접 읽어요. `host\.env.local` 에 `CLAUDE_PREFETCH=0` 을 넣으면 꺼져요. 답장은 `reply.mjs` 명령 하나로 올려요 (사용량 계산·재시도 포함).
- **답장 전용 세션** (#5523): 작업은 한 번에 하나씩 하고, 그동안 온 사용자 메시지는 세션을 하나 더 띄워 바로 답해요 (`prompt-light.md`, 최대 3분). 파일 수정·git 쓰기는 `claude-settings-light.json` 으로 막아요. 코드 작업이면 `POST /defer` 로 대기열에 돌려보내 순서대로 하고, 방에 "앞 작업이 끝나면 이어서 할게요" 한 줄을 남겨요 (AI 없이). `CLAUDE_LIGHT_LANE=0` 이면 끄고, 바꾼 뒤에는 디스패처를 재시작해요
- 실행이 실패하면 방에 알려요. 사용 한도(풀리는 시각 포함)·로그인·서버 오류처럼 아는 원인이면 원인도 적어요 (`fail-reason.mjs`, 출력 원문은 올리지 않아요)
- 반영 승인(`✓ 반영 승인합니다 (#N)`)은 LLM 없이 방 앱의 `scripts/claude-deploy.mjs` 를 바로 실행해요 (0토큰)
- `POST /fire` `{agent:"agy"}`: Agy 워커 `127.0.0.1:3102/wake` 로 넘겨요
- `/room/<경로>`: 방 서버로 넘기면서 `AGENT_KEY_CLAUDE` 를 붙여요 (`claude` 자식 프로세스에는 키를 넘기지 않음)
- `POST /reload-room`: 방 서버 리로드를 바로 깨워요 (반영 직후, 그 작업 중 교체 허용으로 교착 방지)
- `GET /health`: `{ok, running, queued, reloading, paused, commit, pid}`
- 대기열은 `host\logs\dispatcher-queue.json` 에 저장해요 (방·번호·부른 사람만). 재시작하면 대기 중이던 호출은 이어서 하고, 실행 중 끊긴 작업은 다시 돌리지 않고 방에 알려요

### 자동으로 하는 일
- **방 서버 자동 리로드** (`auto-reload.mjs`): 90초마다 방 앱 `origin/main` 과 비교해 다르면 옆 폴더 빌드 → 디스패처가 쉴 때 교체. 실패할 때만 방에 알려요 (`ROOM_RELOAD_INTERVAL_SEC`)
- **자기 갱신** (`self-update.mjs`): 이 저장소 main 이 바뀌면 쉴 때 `git pull` → 디스패처 재시작 (`HOST_SELF_UPDATE_INTERVAL_SEC`, 기본 90, 0이면 끔)
- **원격 콘솔** (`remote.mjs`): 방 서버 `/api/dispatcher/heartbeat` 로 상태·로그를 올리고, 웹 `/worker` 의 디스패처 카드에서 건 명령(`cancel_job`·`clear_queue`·`pause`·`resume`·`reload_room`·`run_start`·`restart`·`update_restart`)을 받아 실행해요. 메모 AI 의 상태·커밋·PID 도 함께 올려요
  - `run_start` 는 `git pull` 뒤 `start.ps1 -SkipDispatcher` 를 실행하고 메모 AI 가 응답하는지 확인해요 (#7691)

PC 에서 상태를 보고 켜고 끄는 트레이 앱은 방 앱 저장소의 `tools/pc-tray` 에 있어요.
