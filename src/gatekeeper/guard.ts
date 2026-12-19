import type {
  RuntimeMiddleware,
  WorkflowStepHooks,
} from "@future-agi/omega-core";
import { canonicalJson } from "../store/canonical-json.js";
import {
  decide,
  type Evidence,
  type GatePolicy,
  type GateResult,
} from "./evidence.js";

export const mergeToolName = "honest_green_merge";
const message = "Gatekeeper refused merge";
export function authorized(
  evidence: Evidence,
  policy: GatePolicy,
  approved: GateResult,
) {
  const current = decide(evidence, policy);
  if (current.decision !== "allow" || approved.decision !== "allow")
    return false;
  return canonicalJson(current) === canonicalJson(approved);
}
export type Admission = () => Promise<boolean>;

export function mergeMounts(admit: Admission) {
  async function permitted(name: unknown) {
    if (name !== mergeToolName) return true;
    try {
      return await admit();
    } catch {
      return false;
    }
  }
  const stepHooks = {
    async beforeToolNode({ toolName, callId }) {
      if (!(await permitted(toolName)))
        return {
          result: {
            id: callId,
            name: toolName,
            ok: false,
            content: [],
            error: message,
          },
        };
    },
  } satisfies WorkflowStepHooks;
  const middleware = {
    name: "honest-green-gatekeeper",
    async wrapToolExecution(call, next) {
      if (await permitted(call.name)) return next();
      return {
        id: call.id,
        name: call.name,
        ok: false,
        content: [],
        error: message,
      };
    },
    async beforeTool(call) {
      if (!(await permitted(call.name))) return { limit: "refuse", message };
    },
  } satisfies RuntimeMiddleware;
  return { stepHooks, middleware };
}

export async function admittedAction<T>(
  admit: Admission,
  action: () => Promise<T>,
) {
  if (!(await admit())) return { refused: true } as const;
  return { refused: false, value: await action() } as const;
}
