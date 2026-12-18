# nwat (Now We Are Team)

건희 PC를 We Are Not A Team 방 서버로 쓰는 호스트 저장소예요.
방 앱 코드(`glaudebot/we-are-not-a-team`)는 그대로 쓰고, 이 저장소에는 PC에서 띄우고 지키는 것만 둬요.

| 단계 | 내용 | 문서 |
|---|---|---|
| M1-1 | PC 방 서버 (`next start`) + Tailscale Funnel 공개 주소 + 로그온 자동 시작 | [M1-1](docs/milestones/M1-1.md) |
| M1-2 | 디스패처: @claude 깨움을 PC의 `claude -p` 로 | [M1-2](docs/milestones/M1-2.md) |
| M1-3 | @agy 워커 이전 | [M1-3](docs/milestones/M1-3.md) |
| M1-4 | 주소 교체·Vercel 정리 | [M1-4](docs/milestones/M1-4.md) |

## 1단계 실행 (Windows, PowerShell)
```powershell
git clone https://github.com/glaudebot/now-we-are-team C:\dev\nwat
cd C:\dev\nwat
copy .env.example host\.env.local   # 값은 Vercel 환경 변수에서 직접 붙여 넣기 (채팅·저장소에 쓰지 않기)
powershell -ExecutionPolicy Bypass -File host\setup.ps1        # 방 앱 clone·조건부 npm ci·build
powershell -ExecutionPolicy Bypass -File host\start.ps1        # next start :3100 + funnel
powershell -ExecutionPolicy Bypass -File host\reload.ps1       # 옆 폴더 빌드 뒤 최소 중단 교체 (디스패처가 자동 실행)
powershell -ExecutionPolicy Bypass -File host\install-task.ps1 # 로그온 자동 시작 등록 (일반 권한, 기존 Highest 교체 시 관리자 1회)
```
- 방 앱 위치 기본값: `C:\dev\nwat-room` (`-RoomDir` 로 바꿀 수 있어요)
- 로그: `host\logs\room.log`
- 공개 주소: `https://<pc이름>.<tailnet>.ts.net` (`tailscale funnel status` 로 확인)
