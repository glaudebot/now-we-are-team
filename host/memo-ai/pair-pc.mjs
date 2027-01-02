// 이 노트북을 데스크톱 리모컨(not-a-remote)에 등록한다. 음성 명령으로 데스크톱을 조작할 때 한 번만 하면 된다.
// 실행: node host/memo-ai/pair-pc.mjs  (데스크톱 트레이의 폰 등록 창에 보이는 코드를 넣는다)
import { createInterface } from "node:readline/promises";
import { PC, pairPc } from "./pc.mjs";

const input = createInterface({ input: process.stdin, output: process.stdout });
try {
  const code = (await input.question("데스크톱에 보이는 등록 코드 6자리: ")).replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) throw new Error("코드는 숫자 6자리예요.");
  const name = await pairPc(`https://${PC}.tail40ea22.ts.net:8446`, code);
  console.log(`${name}에 등록했어요. 이제 음성으로 조작할 수 있어요.`);
} catch (e) {
  console.error(`등록하지 못했어요. ${e.message}`);
  process.exitCode = 1;
} finally {
  input.close();
}
