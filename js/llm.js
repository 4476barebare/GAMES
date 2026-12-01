/**
 * llm.js
 * Gemini API 通信・Structured Outputs（チー赤5識別/ポン/カン対応）
 * ・座席別APIキーは storage.js から通信時のみ取得（gameState には保持しない）
 * ・通信タイムアウト（12秒）＋ HTTP 503/混雑連続（2回）や上限・認証エラー時は自動で内蔵AIへ切替
 * ・旧モデル gemini-2.5-flash 指定時は自動で後継の gemini-3.5-flash-lite へ正規化
 * ・内蔵AI／Gemini API ともに各NPCキャラクターの口調と思考イメージで出力
 */

import { labelToKind } from "./tiles.js";
import { getLegalActions, chooseFallbackAction } from "./engine.js";
import { buildTurnPromptMarkdown } from "./markdown.js";
import { getSeatApiKey } from "./storage.js";
import { buildNpcBuiltinResponse, buildNpcFallbackErrorResponse } from "./npc.js";

const API_TIMEOUT_MS = 12000;
const MAX_CONSECUTIVE_TRANSIENT_ERRORS = 2;

const DEPRECATED_MODEL_MAP = {
  "gemini-2.5-flash": "gemini-3.5-flash-lite",
  "gemini-2.5-pro": "gemini-3.8-flash"
};

// 同一半荘内での連続混雑エラー回数および自動切替記録（オンライン競合リトライ時の再発防止）
const consecutiveTransientErrors = new Map();
const forcedBuiltinReasons = new Map();

export function resetLlmSessionState() {
  consecutiveTransientErrors.clear();
  forcedBuiltinReasons.clear();
}

export function normalizeGeminiModelId(modelId) {
  const raw = String(modelId || "builtin").trim();
  if (!raw) return "builtin";
  return DEPRECATED_MODEL_MAP[raw] || raw;
}

function getSeatRuntimeKey(state, seatIndex) {
  const p = state?.players?.[seatIndex];
  return `${state?.roomId || "local"}:${seatIndex}:${p?.id || ""}`;
}

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    action: {
      type: "STRING",
      enum: ["discard", "riichi", "tsumo", "ron", "pon", "chi", "daiminkan", "ankan", "kakan", "pass"]
    },
    tile: {
      type: "STRING",
      description: "対象となる牌表記（例: 東, 9s, 0m）。pass時は空文字。"
    },
    consume: {
      type: "ARRAY",
      items: { type: "STRING" },
      description: "actionがchiの場合のみ、手牌から出す2枚の牌表記（例: ['2m', '3m'] または ['0m', '6m']）。それ以外は空配列。"
    },
    thought: {
      type: "STRING",
      description: "キャラクターの口調・一人称で語る選択理由や押し引きの読み（50〜110文字程度の日本語）"
    },
    talk: {
      type: "STRING",
      description: "卓上の吹き出しに出すキャラクターらしい短い一言セリフ（24文字以内・鉤括弧なし）"
    }
  },
  required: ["action", "tile", "consume", "thought", "talk"]
};

function matchLegalAction(legalActions, rawDecision) {
  if (!rawDecision || !rawDecision.action) return null;
  const actType = rawDecision.action;

  if (["tsumo", "ron", "pass", "pon", "daiminkan"].includes(actType)) {
    return legalActions.find((a) => a.action === actType) || null;
  }

  if (actType === "chi") {
    const chiOptions = legalActions.filter((a) => a.action === "chi");
    if (chiOptions.length === 0) return null;
    if (chiOptions.length === 1) return chiOptions[0];

    const reqLabels = Array.isArray(rawDecision.consume)
      ? rawDecision.consume.map((s) => String(s).trim()).sort()
      : [];

    const exactMatch = chiOptions.find((opt) => {
      const optLabels = opt.consume.map((s) => String(s).trim()).sort();
      return optLabels.length === reqLabels.length && optLabels.every((v, i) => v === reqLabels[i]);
    });
    if (exactMatch) return exactMatch;

    const reqKinds = Array.isArray(rawDecision.consume)
      ? rawDecision.consume.map(labelToKind).sort((a, b) => a - b)
      : [];
    const kindMatch = chiOptions.find((opt) => {
      const optKinds = opt.consume.map(labelToKind).sort((a, b) => a - b);
      return optKinds.length === reqKinds.length && optKinds.every((v, i) => v === reqKinds[i]);
    });
    return kindMatch || chiOptions[0];
  }

  if (["discard", "riichi", "ankan", "kakan"].includes(actType)) {
    const exact = legalActions.find(
      (a) => a.action === actType && a.tile === String(rawDecision.tile).trim()
    );
    if (exact) return exact;

    const targetKind = labelToKind(rawDecision.tile);
    if (targetKind !== -1) {
      const kindMatch = legalActions.find(
        (a) => a.action === actType && labelToKind(a.tile) === targetKind
      );
      if (kindMatch) return kindMatch;
    }
  }
  return null;
}

function classifyApiError(status, errText) {
  const body = String(errText || "");
  const isQuotaPattern =
    /RESOURCE_EXHAUSTED|QUOTA|RATE_LIMIT|INSUFFICIENT_QUOTA|BILLING|TOKEN.*LIMIT|EXCEEDED/i.test(
      body
    );
  const isAuthPattern =
    /API_KEY_INVALID|INVALID_ARGUMENT.*API.?KEY|PERMISSION_DENIED|UNAUTHENTICATED/i.test(
      body
    );
  const isModelNotFoundPattern = /NOT_FOUND|MODEL.*NOT.*FOUND|DEPRECATED|NO LONGER AVAILABLE/i.test(
    body
  );
  const isOverloadPattern = /HIGH DEMAND|OVERLOADED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED/i.test(
    body
  );

  if (status === 429 || status === 402 || isQuotaPattern) {
    return {
      shouldSwitchToBuiltin: true,
      isTransient: false,
      shortReason: `HTTP ${status} / APIトークン・クォータ上限到達`
    };
  }
  if (status === 401 || status === 403 || isAuthPattern) {
    return {
      shouldSwitchToBuiltin: true,
      isTransient: false,
      shortReason: `HTTP ${status} / APIキー認証・権限エラー`
    };
  }
  if (status === 404 || isModelNotFoundPattern) {
    return {
      shouldSwitchToBuiltin: true,
      isTransient: false,
      shortReason: `HTTP ${status} / 指定モデル利用不可`
    };
  }
  if (status === 500 || status === 502 || status === 503 || status === 504 || isOverloadPattern) {
    return {
      shouldSwitchToBuiltin: false,
      isTransient: true,
      shortReason: `HTTP ${status} / モデル混雑・一時障害`
    };
  }
  return {
    shouldSwitchToBuiltin: false,
    isTransient: false,
    shortReason: `HTTP ${status}`
  };
}

async function callGeminiEndpoint({ apiKey, model, systemPrompt, userPrompt }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: systemPrompt }]
    },
    contents: [
      {
        role: "user",
        parts: [{ text: userPrompt }]
      }
    ],
    generationConfig: {
      temperature: 0.45,
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA
    }
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (fetchErr) {
    clearTimeout(timeoutId);
    if (fetchErr && fetchErr.name === "AbortError") {
      const err = new Error(`Gemini API Timeout (${Math.round(API_TIMEOUT_MS / 1000)}秒超過)`);
      err.shouldSwitchToBuiltin = false;
      err.isTransient = true;
      err.shortReason = `応答タイムアウト(${Math.round(API_TIMEOUT_MS / 1000)}秒)`;
      throw err;
    }
    const err = new Error(`Gemini Network Error: ${fetchErr?.message || fetchErr}`);
    err.shouldSwitchToBuiltin = false;
    err.isTransient = true;
    err.shortReason = "ネットワーク通信エラー";
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    const errText = await res.text();
    const classified = classifyApiError(res.status, errText);
    const err = new Error(`Gemini API Error (${res.status}): ${errText.slice(0, 140)}`);
    err.shouldSwitchToBuiltin = classified.shouldSwitchToBuiltin;
    err.isTransient = classified.isTransient;
    err.shortReason = classified.shortReason;
    throw err;
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    const err = new Error("Gemini API returned empty content");
    err.isTransient = true;
    err.shortReason = "空レスポンス";
    throw err;
  }

  return JSON.parse(text);
}

function cleanTalkText(raw) {
  return String(raw || "")
    .trim()
    .replace(/^[「『"']|[」』"']$/g, "")
    .trim();
}

function buildBuiltinDecision(state, seatIndex, prefixNote = "") {
  const fallback = chooseFallbackAction(state, seatIndex);
  const npcResp = buildNpcBuiltinResponse(state, seatIndex, fallback, prefixNote);
  return {
    actionObj: fallback,
    thought: npcResp.thought,
    talk: npcResp.talk,
    switchedToBuiltin: false,
    switchReason: ""
  };
}

export async function decideAiMove({ state, seatIndex, apiKeySeatIndex, baseRulesMd, personaPrompt }) {
  const player = state.players[seatIndex];
  const legalActions = getLegalActions(state, seatIndex);
  const model = normalizeGeminiModelId(player.aiConfig?.model || "builtin");
  const seatKey = getSeatRuntimeKey(state, seatIndex);

  if (player.aiConfig?.fallbackActive || forcedBuiltinReasons.has(seatKey)) {
    return buildBuiltinDecision(state, seatIndex, "[内蔵切替中]");
  }

  const keyTargetSeat = Number.isInteger(apiKeySeatIndex) ? apiKeySeatIndex : seatIndex;
  const effectiveApiKey = getSeatApiKey(keyTargetSeat);
  if (!effectiveApiKey || model === "builtin") {
    return buildBuiltinDecision(state, seatIndex);
  }

  // 合法手が1択のみ（リーチ中のツモ切り等）はAPIを叩かず即実行して速度向上＆枠節約
  if (legalActions.length === 1) {
    const onlyAct = legalActions[0];
    const npcResp = buildNpcBuiltinResponse(state, seatIndex, onlyAct);
    return {
      actionObj: onlyAct,
      thought: npcResp.thought,
      talk: npcResp.talk,
      switchedToBuiltin: false,
      switchReason: ""
    };
  }

  const customRule = player.aiConfig?.customPrompt
    ? `\n# 追加の特別作戦指示\n${player.aiConfig.customPrompt}\n`
    : "";

  const systemPrompt = `${baseRulesMd}\n\n# あなたのキャラクター・打ち筋・口調\n${personaPrompt}${customRule}\n※ thoughtと思考理由・talk（吹き出し台詞）は必ずこのキャラクターの口調と一人称で出力してください。`;
  const userPrompt = buildTurnPromptMarkdown(state, seatIndex);

  try {
    const decision1 = await callGeminiEndpoint({
      apiKey: effectiveApiKey,
      model,
      systemPrompt,
      userPrompt
    });
    const valid1 = matchLegalAction(legalActions, decision1);
    if (valid1) {
      consecutiveTransientErrors.set(seatKey, 0);
      return {
        actionObj: valid1,
        thought: decision1.thought || "",
        talk: cleanTalkText(decision1.talk),
        switchedToBuiltin: false,
        switchReason: ""
      };
    }

    const retryPrompt = `${userPrompt}\n\n【エラー修正指示】前回の回答 \`${JSON.stringify(decision1)}\` は合法アクション一覧に含まれていません。必ずセクション5のリストにある有効な行動を選び直してください。`;

    const decision2 = await callGeminiEndpoint({
      apiKey: effectiveApiKey,
      model,
      systemPrompt,
      userPrompt: retryPrompt
    });
    const valid2 = matchLegalAction(legalActions, decision2);
    if (valid2) {
      consecutiveTransientErrors.set(seatKey, 0);
      return {
        actionObj: valid2,
        thought: decision2.thought || "",
        talk: cleanTalkText(decision2.talk),
        switchedToBuiltin: false,
        switchReason: ""
      };
    }

    throw new Error("AI failed to return a legal move after retry");
  } catch (err) {
    console.warn("AI fallback triggered:", err);
    const fallback = chooseFallbackAction(state, seatIndex);
    const personaId = player.aiConfig?.personaId || "digital_balanced";

    let shouldSwitch = Boolean(err.shouldSwitchToBuiltin);
    let reason = err.shortReason || "APIエラー";

    if (!shouldSwitch && err.isTransient) {
      const nextCount = (consecutiveTransientErrors.get(seatKey) || 0) + 1;
      consecutiveTransientErrors.set(seatKey, nextCount);
      if (nextCount >= MAX_CONSECUTIVE_TRANSIENT_ERRORS) {
        shouldSwitch = true;
        reason = `${reason}（${nextCount}回連続）`;
      }
    }

    if (shouldSwitch) {
      forcedBuiltinReasons.set(seatKey, reason);
      const errResp = buildNpcFallbackErrorResponse(personaId, "quota", reason);
      return {
        actionObj: fallback,
        thought: errResp.thought,
        talk: errResp.talk,
        switchedToBuiltin: true,
        switchReason: reason
      };
    }

    const errResp = buildNpcFallbackErrorResponse(personaId, "error", err.shortReason || err.message);
    return {
      actionObj: fallback,
      thought: errResp.thought,
      talk: errResp.talk,
      switchedToBuiltin: false,
      switchReason: ""
    };
  }
}
