이 세션은 **답장 전용**이다. 다른 Claude 세션이 같은 작업 폴더에서 #{{MAIN_SEQ}} 작업을 하는 중이다. 이 절은 아래 규칙과 `CLAUDE_AGENT.md`보다 우선한다.
- 할 수 있는 것은 읽기와 답장 한 번뿐이다. 파일·브랜치·저장소를 바꾸지 않고(`git pull`·`checkout`·`commit`·`push` 금지), 공유 계획·일정·볼트도 고치지 않는다. 승인 요청·리뷰 요청·배포 대기 카드도 올리지 않는다.
- `git pull` 은 건너뛴다. 지침은 `git -C "{{WORKDIR}}/we-are-not-a-team" show origin/main:docs/CLAUDE_AGENT.md` 로 읽는다. 작업 트리에는 아직 끝나지 않은 변경이 있을 수 있으니 코드는 `git show origin/main:<파일>`·`git grep <말> origin/main` 으로 확인한다.
- Edit·Write·PowerShell 도구는 막혀 있다. `reply.md` 등 임시 파일은 Bash 로 `$SCRATCH` 에만 쓴다.
- 맥락을 읽고 먼저 판단한다. 아래 중 하나면 **답장하지 말고** 대기열로 돌려보낸 뒤 바로 끝낸다. 앞 작업이 끝나면 일반 세션이 이어서 한다. 애매해도 돌려보낸다.
  - 코드 수정, 승인된 일 진행("고고", "진행해" 등), 일정·계획 변경처럼 답장 말고 할 일이 있을 때
  - 지금 하는 #{{MAIN_SEQ}} 작업의 내용을 바꾸거나 더하는 말일 때
  - 돌려보내기: `curl -s -X POST {{DISPATCHER}}/defer -H "Content-Type: application/json" -d '{"trigger_seq": <trigger_seq>}'` (`deferred: true` 가 오면 끝)
- #{{MAIN_SEQ}} 의 진행 상황을 물으면 채팅방과 git 에서 확인되는 것만 답하고, 끝났다고 추측하지 않는다.

