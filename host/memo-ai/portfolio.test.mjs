import { test } from "node:test";
import assert from "node:assert/strict";
import { asNumber, MAX_PARSE_IMAGE, MAX_PARSE_TEXT, parsePortfolio, PORTFOLIO_PARSE, toPortfolioDraft } from "./portfolio.mjs";
import { HttpError } from "./request.mjs";

const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };
const PNG = { mediaType: "image/png", data: "iVBORw0KGgoA" };

const asset = {
  kind: "hold",
  market: "KR",
  name: " 삼성전자 ",
  symbol: "",
  currency: "KRW",
  quantity: "1,234",
  average: "70000",
  price: "",
  cost: "",
  value: "",
  profit: "-1,200",
};

test("parsePortfolio: 글·이미지 검증 및 크기 제한(413)", () => {
  assert.equal(parsePortfolio(null), null);
  assert.equal(parsePortfolio({ text: "   " }), null);
  assert.equal(parsePortfolio({ text: 123 }), null);
  assert.equal(parsePortfolio({ image: { mediaType: "image/gif", data: "R0lGODlh" } }), null);
  assert.equal(parsePortfolio({ image: { mediaType: "image/jpeg", data: "iVBORw0KGgoA" } }), null);
  assert.equal(parsePortfolio({ image: { mediaType: "image/jpeg", data: "/9j/4A" } }), null);

  assert.deepEqual(parsePortfolio({ text: "  삼성전자 10주  " }), { text: "삼성전자 10주" });
  assert.deepEqual(parsePortfolio({ image: JPEG }), { text: "", image: JPEG });
  assert.deepEqual(parsePortfolio({ text: "키움", image: PNG }), { text: "키움", image: PNG });

  assert.throws(() => parsePortfolio({ text: "가".repeat(MAX_PARSE_TEXT + 1) }), (e) => e instanceof HttpError && e.status === 413);
  assert.throws(
    () => parsePortfolio({ image: { mediaType: "image/jpeg", data: `/9j/${"A".repeat(MAX_PARSE_IMAGE)}` } }),
    (e) => e instanceof HttpError && e.status === 413,
  );
});

test("PORTFOLIO_PARSE.supportsAgy: 글만 있으면 Agy 허용, 이미지가 있으면 Claude 전용", () => {
  assert.equal(PORTFOLIO_PARSE.supportsAgy({ text: "삼성전자 10주" }), true);
  assert.equal(PORTFOLIO_PARSE.supportsAgy({ text: "", image: JPEG }), false);
});

test("asNumber: 쉼표와 + 를 떼고 수가 아니면 null", () => {
  assert.equal(asNumber("1,234.50"), "1234.50");
  assert.equal(asNumber("+12", true), "12");
  assert.equal(asNumber("-12", true), "-12");
  assert.equal(asNumber("-12"), null);
  for (const bad of ["", "7만", "1.2.3", "1e5", "12%", 12, null]) assert.equal(asNumber(bad), null);
});

test("toPortfolioDraft: 숫자와 이름을 다듬고 안 보이는 값은 null, 잘못된 모양은 null", () => {
  assert.deepEqual(toPortfolioDraft({ broker: "키움증권", assets: [asset] }), {
    broker: "키움증권",
    assets: [
      {
        kind: "hold",
        market: "KR",
        name: "삼성전자",
        symbol: "",
        currency: "KRW",
        quantity: "1234",
        average: "70000",
        price: null,
        cost: null,
        value: null,
        profit: "-1200",
      },
    ],
  });

  const mixed = [
    { ...asset, market: "JP" },
    { ...asset, kind: "watch" },
    { ...asset, name: " " },
    null,
    { ...asset, name: "", symbol: "AAPL" },
  ];
  assert.deepEqual(toPortfolioDraft({ broker: "", assets: mixed }).assets.map((a) => a.symbol), ["AAPL"]);
  assert.deepEqual(toPortfolioDraft({ broker: "", assets: [] }).assets, []);
  assert.equal(toPortfolioDraft(undefined), null);
  assert.equal(toPortfolioDraft({ broker: "" }), null);
});
