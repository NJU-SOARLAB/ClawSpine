"""Explicit small LIVE Hindsight smoke. This invokes configured cloud models.

Run only intentionally, never as a free dashboard health check. Polling async
status is deterministic. Existing event IDs are reused on retry.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import time
from urllib.error import URLError

from .memory import Memory, write_json


def run(config: dict, output: Path) -> dict:
    memory = Memory(config)
    records = []

    def invoke(action, scope="engineering", **params):
        result = memory.call(action, scope, **params)
        records.append({"action": action, "scope": scope, "request": params, "result": result})
        write_json(output, {"status": "running", "records": records})
        return result

    def completed(scope, receipt):
        if not receipt.get("available"):
            return False
        deadline = time.monotonic() + 240
        while time.monotonic() < deadline:
            status = invoke("operation_status", scope, operation_id=receipt["operation_id"])
            state = status.get("data", {}).get("status")
            if state in {"completed", "failed", "cancelled"}:
                return state == "completed"
            if not status.get("available"):
                return False
            time.sleep(3)
        return False

    engineering = invoke("retain", event_id="smoke-20260926/engineering-v1",
        content="ClawSpine工程经验（2026-09-25）：原生DSH route_notes插件缺少outputs schema和render时注册失败；补齐本机DSH版本要求的outputs和render后，真实ToolRuntime.register成功。该修复是接口兼容，不是导航能力涨分。下一次仍应核对实际DSH版本和原生注册回执。",
        source={"artifact": "docs/self-evolution/qwen-preflight-10h-20260925.md", "version": "2026-09-25"}, kind="incident_resolution")
    research = invoke("retain", "research-dev", event_id="smoke-20260926/research-v1",
        content="HGM研究来源为https://github.com/metauto-ai/HGM；ClawSpine计划借鉴其进化家族选择思想。这里仅记录研究线索，尚不能据此声明本项目取得稳定导航增益。必须分开报告小样本selection涨分、DEV回退和总体结论；论文声称与本项目实测不能混同。",
        source={"url": "https://github.com/metauto-ai/HGM", "local_design": "docs/dev_plan/self_evolution_2026_09_25.md", "retrieved_at": "2026-09-25"},
        kind="research_method", knowledge_status="hypothesis")
    first_ok = completed("engineering", engineering)
    research_ok = completed("research-dev", research)
    # New tool object proves client/process-local state is not the memory store.
    memory = Memory(config)
    recall = invoke("recall", query="route_notes插件注册失败的接口原因与修复是什么？")
    research_recall = invoke("recall", "research-dev", query="HGM研究线索的来源以及是否已经证明导航提升？")
    reflect = invoke("reflect", "research-dev", query="根据已记录的HGM研究线索，哪些结论还需要本项目实测？")
    original = invoke("retain", event_id="smoke-20260926/diagnostic-hypothesis-v1",
        content="受控冒烟中的假设，不是真实集群事实：诊断样例smoke-sensor最初猜测黑图来自显卡型号，尚未验证。",
        source={"artifact": "memory_smoke.py synthetic correction fixture", "version": "v1"}, knowledge_status="hypothesis")
    original_ok = completed("engineering", original)
    correction = invoke("correct", event_id="smoke-20260926/diagnostic-correction-v2",
        supersedes=["smoke-20260926/diagnostic-hypothesis-v1"],
        content="受控冒烟纠正样例smoke-sensor：fixture证据显示缺失的是RGB回执，不支持此前显卡型号猜测。这是记忆纠正协议测试，不表示真实H100故障已经按此解决。",
        source={"artifact": "memory_smoke.py synthetic correction fixture", "version": "v2"})
    correction_ok = completed("engineering", correction)
    corrected_recall = invoke("recall", query="smoke-sensor纠正后的原因")
    guarded_reflect = invoke("reflect", query="smoke-sensor诊断结论")
    source = invoke("get", event_id="smoke-20260926/diagnostic-hypothesis-v1")
    offline = Memory(config, opener=lambda *a, **k: (_ for _ in ()).throw(URLError("controlled-offline")))
    fallback = offline.call("recall", query="service unavailable")
    records.append({"action": "controlled_offline", "result": fallback})
    def has_source(result, document_id):
        return any(row.get("document_id") == document_id for row in result.get("data", {}).get("results", []))
    checks = {
        "engineering_retain_and_recall": first_ok and has_source(recall, engineering.get("document_id")),
        "research_provenance_and_reflect": research_ok and has_source(research_recall, research.get("document_id")) and reflect.get("available", False),
        "client_restart_and_source_recovery": recall.get("available", False) and source.get("available", False),
        "immutable_correction_and_derived_fallback": original_ok and correction_ok and bool(corrected_recall.get("corrections")) and not has_source(corrected_recall, original.get("document_id")) and guarded_reflect.get("error") == "derived_invalidation_unverified",
        "service_outage_is_explicit_nonblocking": fallback.get("available") is False and fallback.get("fallback", {}).get("kind") == "facts_and_documents",
    }
    result = {"status": "passed" if all(checks.values()) else "failed", "checks": checks,
              "records": records, "limitations": ["Small protocol/provenance smoke, not retrieval-quality benchmark or cross-day durability proof.",
                "Correction conservatively excludes derived knowledge; upstream derived invalidation is not claimed.",
                "Controlled-offline test injects transport unavailability and does not shut down the live service."]}
    write_json(output, result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    result = run(json.loads(args.config.read_text()), args.output)
    print(json.dumps({"status": result["status"], "checks": result["checks"], "artifact": str(args.output)}, ensure_ascii=False))
    raise SystemExit(0 if result["status"] == "passed" else 1)


if __name__ == "__main__":
    main()
