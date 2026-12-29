// 리모컨 앱(not-a-remote)의 켜기: 이 PC 와 같은 공유기에 랜선으로 연결된 PC 에 매직 패킷(WOL)을 보낸다.
// 아무 기기나 켜지 못하게 여기 적힌 PC 에만 보낸다. 신호에는 답이 없어서 켜졌는지는 폰이 PC 에 직접 확인한다.
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

/** 켤 수 있는 PC: Tailscale 이름 → 유선 랜카드 주소. 랜카드나 메인보드를 바꾸면 고친다. */
const PCS = { "desktop-fig0egd": "D8-43-AE-9E-A5-8E" };
const PORT = 9;
const ROUNDS = 3;

/** {pc} 를 확인해 {mac} 으로 바꾼다. 모르는 PC 면 null */
export function parseWake(body, pcs = PCS) {
  const name = typeof body?.pc === "string" ? body.pc.toLowerCase() : "";
  return Object.hasOwn(pcs, name) ? { mac: pcs[name] } : null;
}

/** FF 6번 뒤에 랜카드 주소 16번 */
export function magicPacket(mac) {
  const address = Buffer.from(mac.replace(/[:-]/g, ""), "hex");
  if (address.length !== 6) throw new Error("bad mac");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(address)]);
}

/** 집 안 망마다 보낼 곳. Tailscale 처럼 혼자 쓰는 망(/32)과 자기 자신은 뺀다. */
export function broadcasts(interfaces = networkInterfaces()) {
  return Object.values(interfaces).flat()
    .filter((a) => a.family === "IPv4" && !a.internal && a.netmask !== "255.255.255.255")
    .map((a) => {
      const mask = a.netmask.split(".").map(Number);
      return { from: a.address, to: a.address.split(".").map((n, i) => Number(n) | (~mask[i] & 255)).join(".") };
    });
}

async function sendFrom({ from, to }, packet, port) {
  const socket = createSocket("udp4");
  try {
    await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, from, resolve);
    });
    socket.setBroadcast(true);
    // Wi-Fi 에서 보낸 브로드캐스트는 사라질 수 있어 여러 번 보낸다. 이미 켜진 PC 에는 아무 일도 없다.
    for (let i = 0; i < ROUNDS; i++) {
      if (i) await sleep(200);
      await new Promise((resolve, reject) => socket.send(packet, port, to, (e) => (e ? reject(e) : resolve())));
    }
  } finally {
    socket.close();
  }
}

/** 한 곳으로라도 보냈으면 성공. 모두 실패하면 던진다. */
export async function sendWake({ mac }, targets = broadcasts(), port = PORT) {
  const packet = magicPacket(mac);
  const results = await Promise.allSettled(targets.map((target) => sendFrom(target, packet, port)));
  if (!results.some((r) => r.status === "fulfilled")) throw new Error("wake not sent");
}
