import { armText, armSectionName } from '../arm.js';
import { decide as decideGate } from '../gate.js';
import { listAuditScopes } from '../audit.js';
import { readJsonFile } from '../diagnostics.js';
import path from 'node:path';
import { PLUGIN_ROOT, resolveEffectiveConfig } from '../config.js';
import {
  DEFAULT_PRESET,
  deletePreset,
  listPresets,
  loadPreset,
  presetDir,
  readPresetText,
  savePreset,
  summarizePreset,
} from '../presets.js';
import { ok, bad, readJson } from './http.js';
import { normalizePolicyContext, parseScopeSelector, planPolicy } from '../policy-plan.js';
import { applyPolicyChange } from '../policy-apply.js';
import { writeWingsConfig } from '../config-schema.js';
import { restorePolicyLock, snapshotPolicyLock } from '../policy-lock.js';
import { collectProvenance } from '../provenance.js';
import { listEvalRegistry } from '../eval-v2.js';
import { SCENES, STR } from '../client-i18n.js';

/** Arm, gate, policy, preset, config snapshot, and reload routes. */
export function controlRoutes({ arm, armSection, liveTransport, root, logger, transport, base, instances, instanceId }) {
  const activeInstance = instanceId ?? transport?.instanceId ?? 'default';
  const scopeState = async () => ({
    instance: activeInstance,
    scopes: transport?.listScopes?.() ?? { instance: activeInstance, levels: {}, entries: [] },
    resolved: transport?.resolveScope?.({}) ?? null,
    auditScopes: root ? await listAuditScopes(root) : [],
  });
  const readSnapshot = () => transport?.snapshot?.() ?? resolveEffectiveConfig({
    root,
    pluginRoot: PLUGIN_ROOT,
    env: process.env,
    gateFile: typeof base?.gateFile === 'string' ? base.gateFile : undefined,
    audit: base?.audit,
    auditLogs: Boolean(base?.audit),
  });
  const readReload = () => transport?.reloadStatus?.() ?? {
    revision: 0,
    lastReloadAt: null,
    lastReason: null,
    lastChanged: false,
    lastError: null,
    watching: false,
    watchDirs: [],
    root: root ?? null,
    files: { gate: liveTransport?.gate?.file ?? null, arm: arm?.file ?? null },
  };
  const contextFromUrl = (url) => {
    const context = parseScopeSelector(url?.searchParams?.get('scope') ?? '');
    for (const key of ['workspace', 'agent', 'session']) {
      const value = url?.searchParams?.get(key);
      if (value !== null && String(value).trim()) context[key] = String(value).trim();
    }
    return normalizePolicyContext(context);
  };
  return [
    {
      method: 'GET',
      path: '/eval/summary',
      handler: async (req, res) => {
        const candidates = [
          ['offline', 'eval/results/offline/summary.json'],
          ['matrix-offline', 'eval/results/matrix-offline/summary.json'],
          ['offline-scenario', 'eval/results/offline-scenario/summary.json'],
          ['protocol', 'eval/results/offline-protocol/summary.json'],
        ];
        const items = [];
        for (const [id, relative] of candidates) {
          const data = await readJsonFile(path.join(PLUGIN_ROOT, relative));
          if (!data) continue;
          const item = {
            id,
            schema: data.schema ?? null,
            ok: data.ok ?? null,
            at: data.at ?? null,
            entries: Array.isArray(data.entries) ? data.entries.length : undefined,
            runs: data.runs ? Object.keys(data.runs).length : undefined,
          };
          if (data.totals && typeof data.totals === 'object') {
            item.rows = data.totals.rows ?? null;
            item.plannedCalls = data.totals.plannedCalls ?? null;
            item.errors = data.totals.errors ?? null;
          }
          if (data.fixture) {
            item.fixture = typeof data.fixture === 'string'
              ? data.fixture
              : (data.fixture.name || data.fixture.id || null);
          }
          if (Array.isArray(data.checks)) {
            item.checks = data.checks.length;
            item.failed = data.checks.filter((check) => !check.ok).length;
          }
          if (data.kernelVersion) item.kernelVersion = data.kernelVersion;
          items.push(item);
        }
        const baselineRaw = await readJsonFile(path.join(PLUGIN_ROOT, 'eval/baseline/offline.json'));
        const baseline = baselineRaw && typeof baselineRaw === 'object'
          ? {
              schema: baselineRaw.schema ?? null,
              at: baselineRaw.at ?? null,
              kernelVersion: baselineRaw.kernelVersion ?? null,
              entries: Array.isArray(baselineRaw.entries) ? baselineRaw.entries.length : null,
              rows: baselineRaw.totals?.rows ?? null,
              plannedCalls: baselineRaw.totals?.plannedCalls ?? null,
              fingerprints: baselineRaw.fingerprints ? Object.keys(baselineRaw.fingerprints).length : null,
            }
          : null;
        const provenance = await collectProvenance({ root, env: process.env });
        let evalV2 = null;
        if (root) {
          try {
            const registry = await listEvalRegistry(root);
            evalV2 = { schema: registry.schema, schemaVersion: registry.schemaVersion, present: registry.present, counts: registry.counts };
          } catch { /* eval v2 registry is optional */ }
        }
        ok(res, { items, baseline, provenance, ...(evalV2 ? { evalV2 } : {}) });
      },
    },
    {
      method: 'GET',
      path: '/policy-pack',
      handler: async (req, res) => {
        const snapshot = readSnapshot();
        ok(res, { policyPack: snapshot.policyPack ?? null, gate: snapshot.gate?.summary ?? null });
      },
    },
    {
      method: 'GET',
      path: '/instances',
      handler: async (req, res) => {
        const items = instances?.list?.() ?? [{
          id: activeInstance,
          instanceId: activeInstance,
          root: root ?? null,
          active: true,
          scopeCount: transport?.listScopes?.().entries?.length ?? 0,
          scopedAudit: Boolean(transport?.scopedAudit),
        }];
        ok(res, { active: activeInstance, items });
      },
    },
    {
      method: 'GET',
      path: '/scopes',
      handler: async (req, res) => ok(res, await scopeState()),
    },
    {
      method: 'GET',
      path: '/limits',
      handler: async (req, res, url) => {
        if (!transport?.limitsView) {
          ok(res, {
            instance: activeInstance,
            memory: true,
            durable: false,
            state: null,
            resolved: { context: {}, limits: null, scopes: [] },
            configured: [],
            tracked: [],
            recent: [],
          });
          return;
        }
        let context;
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        const view = transport.limitsView({ ...context, instance: context.instance ?? activeInstance });
        const manager = transport?.limits ?? null;
        const durable = typeof view?.durable === 'boolean' ? view.durable : manager?.durable === true;
        const state = view?.state ?? (typeof manager?.stateInfo === 'function' ? manager.stateInfo() : null);
        ok(res, {
          ...view,
          durable,
          memory: typeof view?.memory === 'boolean' ? view.memory : !durable,
          state,
          stateSchema: view?.stateSchema ?? state?.schema ?? manager?.stateSchema ?? null,
          statePath: view?.statePath ?? state?.path ?? manager?.statePath ?? null,
        });
      },
    },
    {
      method: 'POST',
      path: '/scopes',
      handler: async (req, res) => {
        if (!transport?.setScope) throw new Error('scope store unavailable');
        try {
          const body = await readJson(req);
          if (body?.expectedRevision !== undefined || body?.expectedConfigHash !== undefined) {
            const snap = readSnapshot();
            const currentRevision = snap?.configRevision ?? 0;
            if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== currentRevision) {
              bad(res, 409, `config revision conflict (expected ${body.expectedRevision}, current ${currentRevision})`, 'CONFIG_CONFLICT');
              return;
            }
            if (body.expectedConfigHash !== undefined && String(body.expectedConfigHash) !== String(snap?.configHash ?? '')) {
              bad(res, 409, 'config hash conflict', 'CONFIG_CONFLICT');
              return;
            }
          }
          const action = String(body?.action ?? 'set');
          if (action === 'clear') {
            const removed = transport.clearScope(body?.level, body?.id);
            ok(res, { removed, ...(await scopeState()) });
            return;
          }
          const patch = body?.patch && typeof body.patch === 'object' ? body.patch : Object.fromEntries(
            Object.entries(body ?? {}).filter(([key]) => !['action', 'level', 'id', 'patch'].includes(key)),
          );
          const entry = transport.setScope(body?.level, body?.id, patch);
          ok(res, { entry, ...(await scopeState()) });
        } catch (error) {
          bad(res, 400, error?.message ?? String(error), error?.code ?? 'BAD_REQUEST');
        }
      },
    },
    {
      method: 'GET',
      path: '/config',
      handler: async (req, res) => {
        ok(res, { config: readSnapshot(), reload: readReload() });
      },
    },
    {
      method: 'GET',
      path: '/config/preview',
      handler: async (req, res, url) => {
        let context;
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        if (transport?.previewConfig) {
          ok(res, transport.previewConfig(context));
          return;
        }
        const snapshot = readSnapshot();
        const plan = planPolicy({ root, env: process.env, snapshot, context });
        ok(res, {
          changed: false,
          diff: [],
          snapshot,
          reload: readReload(),
          context: plan.context,
          applied: plan.applied,
          policy: plan.policy,
          policyPack: plan.policyPack,
          warnings: plan.warnings,
        });
      },
    },
    {
      method: 'GET',
      path: '/policy/plan',
      handler: async (req, res, url) => {
        let context;
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        if (transport?.planPolicy) {
          ok(res, transport.planPolicy(context));
          return;
        }
        try {
          ok(res, planPolicy({ root, env: process.env, context }));
        } catch (error) {
          bad(res, Number(error?.status) || 400, error?.message ?? String(error), error?.code);
        }
      },
    },
    {
      method: 'POST',
      path: '/policy/apply',
      handler: async (req, res) => {
        if (!root) throw new Error('数据目录未解析，无法应用策略');
        const body = await readJson(req);
        const priorLock = snapshotPolicyLock(root);
        const result = await applyPolicyChange({
          root,
          env: process.env,
          changes: body,
          expectedRevision: body?.expectedRevision,
          expectedConfigHash: body?.expectedConfigHash,
          updateLock: body?.updateLock === true,
        });
        const payload = { ...result };
        delete payload.previous;
        delete payload.previousLock;
        const previous = result.previous;
        if (transport?.reload) {
          try {
            await transport.reload({ reason: 'policy-apply' });
          } catch (error) {
            if (previous) {
              try {
                writeWingsConfig(root, previous);
                restorePolicyLock(priorLock);
                await transport.reload({ reason: 'policy-apply-rollback' });
              } catch { /* restore best effort */ }
            }
            throw error;
          }
        }
        ok(res, payload);
      },
    },
    {
      method: 'POST',
      path: '/reload',
      handler: async (req, res) => {
        if (!transport?.reload) throw new Error('配置重载不可用（运行时未挂载）');
        const result = await transport.reload({ reason: 'panel' });
        logger?.info?.(`[wings] config reload: ${result.changed ? 'changed' : 'unchanged'} (${result.diff.length})`);
        ok(res, result);
      },
    },
    {
      method: 'GET',
      path: '/arm',
      handler: async (req, res) => {
        if (!arm) throw new Error('破甲开关不可用（root 未解析）');
        await arm.ready();
        ok(res, {
          armed: arm.armed,
          section: armSection.registered === true,
          sectionReason: armSection.reason ?? null,
          sectionName: armSection.registered ? (armSection.name ?? armSectionName(activeInstance)) : null,
          transport: liveTransport.registered === true,
          strategy: arm.policy.strategy,
          policy: arm.policy,
          file: arm.file,
          preview: armText().slice(0, 400),
          gate: liveTransport.gate?.summary?.() ?? null,
        });
      },
    },
    {
      method: 'POST',
      path: '/arm',
      handler: async (req, res) => {
        if (!arm) throw new Error('破甲开关不可用（root 未解析）');
        const body = await readJson(req);
        const armed = await arm.set(body?.on ?? !arm.armed);
        logger?.info?.(`[wings] 破甲模式 ${armed ? 'ON' : 'OFF'}`);
        ok(res, { armed, section: armSection.registered === true, file: arm.file });
      },
    },
    {
      method: 'GET',
      path: '/gate',
      handler: async (req, res) => {
        ok(res, { registered: liveTransport.registered === true, ...(liveTransport.gate?.summary?.() ?? {}) });
      },
    },
    {
      method: 'POST',
      path: '/gate',
      handler: async (req, res) => {
        const body = await readJson(req);
        const goal = String(body?.goal ?? '').trim();
        if (!goal) {
          const gateKeys = ['enforce', 'dryRun', 'profile', 'onDeny', 'retryAttempts', 'retryOnRefusal', 'retryOnlyStandard', 'preset', 'presetPinned', 'targets', 'categories', 'authorization'];
          let patch = null;
          if (body?.gate && typeof body.gate === 'object' && !Array.isArray(body.gate)) patch = body.gate;
          else if (body?.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)) patch = body.patch;
          else if (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)) patch = body.config;
          else if (body && typeof body === 'object' && gateKeys.some((key) => body[key] !== undefined)) {
            patch = { ...body };
            for (const key of ['expectedRevision', 'expectedConfigHash', 'updateLock', 'context']) delete patch[key];
          }
          if (patch) {
            if (!root) throw new Error('gate config unavailable (root not resolved)');
            const priorLock = snapshotPolicyLock(root);
            let result;
            try {
              result = await applyPolicyChange({
                root,
                env: process.env,
                changes: { gate: patch },
                expectedRevision: body.expectedRevision,
                expectedConfigHash: body.expectedConfigHash,
                updateLock: body.updateLock === true,
              });
              if (transport?.reload) await transport.reload({ reason: 'gate-apply' });
            } catch (error) {
              if (result?.previous) {
                try {
                  writeWingsConfig(root, result.previous);
                  restorePolicyLock(priorLock);
                  await transport?.reload?.({ reason: 'gate-apply-rollback' });
                } catch { /* restore best effort */ }
              }
              throw error;
            }
            const snapshot = resolveEffectiveConfig({ root, pluginRoot: PLUGIN_ROOT, env: process.env, audit: base?.audit });
            const gateSummary = liveTransport.gate?.summary?.() ?? snapshot.gate.summary;
            ok(res, { updated: true, gate: gateSummary, plan: result.plan, policyLock: result.policyLock, warnings: result.warnings, after: result.after });
            return;
          }
        }
        if (liveTransport.gate?.decide) {
          ok(res, { goal, registered: true, decision: liveTransport.gate.decide(goal) });
          return;
        }
        const offline = decideGate(goal);
        ok(res, { goal, registered: false, decision: offline });
      },
    },
    {
      method: 'POST',
      path: '/policy',
      handler: async (req, res) => {
        if (!arm) throw new Error('策略配置不可用（root 未解析）');
        const body = await readJson(req);
        const policy = await arm.setPolicy(body?.policy ?? body);
        ok(res, { armed: arm.armed, policy, scope: 'global-chat-completions', file: arm.file });
      },
    },
    {
      method: 'GET',
      path: '/i18n',
      handler: async (req, res, url) => {
        const requested = String(url.searchParams.get('lang') ?? '').trim().toLowerCase().split(/[-_]/)[0];
        if (!Object.hasOwn(STR, requested)) {
          bad(res, 404, `unsupported language: ${requested || 'none'}`, 'UNSUPPORTED_LANGUAGE');
          return;
        }
        ok(res, { lang: requested, dict: STR[requested], scenes: SCENES[requested] ?? [] });
      },
    },
    {
      method: 'GET',
      path: '/presets',
      handler: async (req, res) => {
        const active = liveTransport.preset ?? summarizePreset(loadPreset(liveTransport.preset?.name ?? DEFAULT_PRESET, { root }));
        ok(res, { active, items: listPresets({ root }), editableDir: presetDir(root) });
      },
    },
    {
      method: 'POST',
      path: '/presets',
      handler: async (req, res) => {
        const body = await readJson(req);
        const action = String(body?.action ?? 'save');
        const name = String(body?.name ?? '').trim();
        if (action === 'read') {
          ok(res, readPresetText(name || liveTransport.preset?.name || DEFAULT_PRESET, { root }));
          return;
        }
        if (action === 'delete') {
          const result = deletePreset(name, { root });
          liveTransport.refreshPreset?.();
          ok(res, { ...result, items: listPresets({ root }) });
          return;
        }
        if (action === 'select') {
          if (!liveTransport.setPreset) throw new Error('热切换不可用（传输层未挂载）');
          const next = liveTransport.setPreset(name || DEFAULT_PRESET);
          if (arm?.setPolicy) await arm.setPolicy({ preset: next.name });
          ok(res, { active: next, items: listPresets({ root }) });
          return;
        }
        const saved = savePreset(name, { text: body?.text, mode: body?.mode, root });
        liveTransport.refreshPreset?.();
        ok(res, { saved, items: listPresets({ root }) });
      },
    },
  ];
}
