// 대기열 저장: 디스패처가 재시작돼도(자기 갱신·비정상 종료) 받은 @claude 호출을 이어서 한다.
// 방은 202 를 받으면 "받음"으로 처리해 다시 보내지 않으므로, 여기서 잃으면 호출이 사라진다.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** { load() → {running, queue, paused} | null, save(state) }. 저장 실패는 로그만 남기고 깨움 처리를 막지 않는다 */
export function makeQueueStore({ file, log = () => {} }) {
  return {
    load() {
      try {
        if (!existsSync(file)) return null;
        const data = JSON.parse(readFileSync(file, "utf8"));
        return data && typeof data === "object" ? data : null;
      } catch (e) {
        log(`대기열 파일을 읽지 못해 빈 대기열로 시작해요: ${e instanceof Error ? e.message : e}`);
        return null;
      }
    },
    save(state) {
      try {
        // 쓰는 도중 꺼져도 이전 파일이 남게 임시 파일에 쓴 뒤 바꾼다
        writeFileSync(`${file}.tmp`, JSON.stringify(state));
        renameSync(`${file}.tmp`, file);
      } catch (e) {
        log(`대기열 저장 실패: ${e instanceof Error ? e.message : e}`);
      }
    },
  };
}
