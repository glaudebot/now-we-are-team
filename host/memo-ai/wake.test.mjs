import { test } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { broadcasts, magicPacket, parseWake, sendWake } from "./wake.mjs";

const MAC = "01-02-03-0A-0B-0C";

test("적어 둔 PC 만 켠다", () => {
  const pcs = { desk: MAC };
  assert.deepEqual(parseWake({ pc: "DESK" }, pcs), { mac: MAC });
  for (const body of [null, {}, { pc: 1 }, { pc: "nwat" }, { pc: "__proto__" }, { pc: "constructor" }, { mac: MAC }]) {
    assert.equal(parseWake(body, pcs), null);
  }
});

test("매직 패킷은 FF 6번과 랜카드 주소 16번", () => {
  const packet = magicPacket(MAC);
  assert.equal(packet.toString("hex"), "ff".repeat(6) + "0102030a0b0c".repeat(16));
  assert.throws(() => magicPacket("01-02"));
});

test("집 안 망으로만 보낸다", () => {
  const v4 = (address, netmask, internal = false) => ({ family: "IPv4", address, netmask, internal });
  assert.deepEqual(
    broadcasts({
      Tailscale: [v4("100.1.2.3", "255.255.255.255"), { family: "IPv6", address: "fe80::1", netmask: "ffff::", internal: false }],
      "Wi-Fi": [v4("192.168.45.191", "255.255.255.0")],
      Ethernet: [v4("10.0.5.7", "255.255.252.0")],
      Loopback: [v4("127.0.0.1", "255.0.0.0", true)],
    }),
    [{ from: "192.168.45.191", to: "192.168.45.255" }, { from: "10.0.5.7", to: "10.0.7.255" }],
  );
});

test("실제로 세 번 보내고, 보낼 곳이 없으면 실패한다", async () => {
  const receiver = createSocket("udp4");
  await new Promise((r) => receiver.bind(0, "127.0.0.1", r));
  const got = [];
  const all = new Promise((r) => receiver.on("message", (m) => got.push(m) === 3 && r()));
  try {
    await sendWake({ mac: MAC }, [{ from: "127.0.0.1", to: "127.0.0.1" }], receiver.address().port);
    await all;
    assert.ok(got.every((m) => m.equals(magicPacket(MAC))));
  } finally {
    receiver.close();
  }
  await assert.rejects(sendWake({ mac: MAC }, []));
});
