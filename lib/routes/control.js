import { armText, armSectionName } from '../arm.js';
import { decide as decideGate } from '../gate.js';
import { listAuditScopes } from '../audit.js';
import { readJsonFile } from '../diagnostics.js';
import path from 'node:path';
import { readFileSync } from 'node:fs';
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
import { configHashOf, configPathOf, readWingsConfig, writeWingsConfig } from '../config-schema.js';
import { restorePolicyLock, snapshotPolicyLock } from '../policy-lock.js';
import { collectProvenance } from '../provenance.js';
import { listEvalRegistry } from '../eval-v2.js';
import { SCENES, STR } from '../client-i18n.js';
import { applySettingsIntent, recoverSettings, restoreLastGood, settingsStatus, setAutoEnabled, setAutoException, undoLastAuto, withSettingsLock } from '../settings-apply.js';

/** Arm, gate, policy, preset, config snapshot, and reload routes. */
export function controlRoutes({ arm, armSection, liveTransport, root, logger, transport, base, instances, instanceId }) {
  const activeInstance = instanceId ?? transport?.instanceId ?? 'default';
  const coordinator = () => ({
    reload: typeof transport?.reload === 'function' ? (options = {}) => transport.reload(options) : null,
    selfWrite: {
      begin: (id, entries) => transport?.beginSelfWrite?.(id, entries),
      end: (id, options) => transport?.endSelfWrite?.(id, options),
    },
  });
  const applyIntent = (kind, intent, extra = {}) => applySettingsIntent({
    root,
    env: process.env,
    kind,
    intent,
    origin: extra.origin || 'panel',
    auto: extra.auto === true,
    ...coordinator(),
    ...extra,
  });
  const settingsPayload = (result) => ({
    ...result,
    auto: root ? settingsStatus(root, { recover: false }) : null,
    config: readSnapshot(),
    reload: readReload(),
  });
  const autoEnabled = () => {
    if (!root) return true;
    try { return settingsStatus(root, { recover: false }).enabled !== false; } catch { return true; }
  };
  const scopeState = async () => ({
    instance: activeInstance,
    scopes: transport?.listScopes?.() ?? { instance: activeInstance, levels: {}, entries: [] },
    resolved: transport?.resolveScope?.({}) ?? null,
    auditScopes: root ? await listAuditScopes(root) : [],
  });
  const readRawConfig = () => {
    if (!root) throw new Error('data root is required');
    const found = readWingsConfig(root);
    if (found.error || !found.config) {
      const error = new Error(found.error ?? 'wings.config.json is missing');
      error.status = 400;
      error.code = 'CONFIG_INVALID';
      throw error;
    }
    return {
      text: readFileSync(configPathOf(root), 'utf8'),
      revision: Number.isInteger(found.config.revision) ? found.config.revision : 0,
      hash: configHashOf(found.config),
    };
  };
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
          const action = String(body?.action ?? 'set');
          const patch = body?.patch && typeof body.patch === 'object' ? body.patch : Object.fromEntries(
            Object.entries(body ?? {}).filter(([key]) => !['action', 'level', 'id', 'patch', 'expectedRevision', 'expectedConfigHash', 'base'].includes(key)),
          );
          const before = transport.listScopes?.() ?? { entries: [] };
          const existed = (before.entries ?? []).some((item) => item.level === body?.level && item.id === body?.id);
          const intent = action === 'clear'
            ? { action: 'clear', level: body?.level, id: body?.id }
            : { action: 'set', level: body?.level, id: body?.id, patch };
          await applyIntent('scope', intent, {
            auto: false,
            origin: 'manual',
            expectedRevision: body?.expectedRevision ?? body?.base?.revision,
            expectedConfigHash: body?.expectedConfigHash ?? body?.base?.hash,
          });
          const state = await scopeState();
          if (action === 'clear') {
            ok(res, { removed: existed, ...state });
            return;
          }
          const entry = (state.scopes?.entries ?? []).find((item) => item.level === body?.level && item.id === body?.id)
            ?? { level: body?.level, id: body?.id, patch };
          ok(res, { entry, ...state });
        } catch (error) {
          const status = error?.code === 'CONFIG_CONFLICT' || error?.code === 'SETTINGS_LOCKED' ? 409 : Number(error?.status) || 400;
          bad(res, status, error?.message ?? String(error), error?.code ?? 'BAD_REQUEST');
        }
      },
    },
    {
      method: 'GET',
      path: '/config',
      handler: async (req, res) => {
        ok(res, { config: readSnapshot(), reload: readReload(), auto: root ? settingsStatus(root, { recover: false }) : null });
      },
    },
    {
      method: 'GET',
      path: '/config/raw',
      handler: async (req, res) => { ok(res, readRawConfig()); },
    },
    {
      method: 'POST',
      path: '/config/raw',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        const base = body?.base && typeof body.base === 'object' ? body.base : {};
        const result = await applySettingsIntent({
          root,
          env: process.env,
          kind: 'raw',
          intent: { text: body?.text },
          expectedRevision: body?.expectedRevision ?? base.revision,
          expectedConfigHash: body?.expectedConfigHash ?? base.hash,
          origin: 'manual',
          auto: false,
          ...coordinator(),
        });
        ok(res, { ...settingsPayload(result), raw: readRawConfig() });
      },
    },
    {
      method: 'GET',
      path: '/settings/status',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        ok(res, settingsStatus(root, { recover: false }));
      },
    },
    {
      method: 'GET',
      path: '/panel.css',
      handler: async (req, res) => {
        const css = readFileSync(path.join(PLUGIN_ROOT, 'lib', 'client-views', 'panel.css'), 'utf8');
        res.statusCode = 200;
        res.setHeader?.('content-type', 'text/css; charset=utf-8');
        res.setHeader?.('cache-control', 'no-store');
        res.end?.(css);
      },
    },
    {
      method: 'POST',
      path: '/settings/apply',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        const base = body?.base && typeof body.base === 'object' ? body.base : {};
        const intent = body?.intent && typeof body.intent === 'object' ? body.intent : body;
        const result = await applySettingsIntent({
          root,
          env: process.env,
          kind: body?.kind,
          intent,
          expectedRevision: body?.expectedRevision ?? base.revision,
          expectedConfigHash: body?.expectedConfigHash ?? base.hash,
          origin: 'panel',
          auto: true,
          retry: body?.retry === true,
          confirm: body?.confirm === true,
          ...coordinator(),
        });
        ok(res, settingsPayload(result));
      },
    },
    {
      method: 'POST',
      path: '/settings/undo',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const result = await undoLastAuto({ root, env: process.env, ...coordinator() });
        ok(res, settingsPayload(result));
      },
    },
    {
      method: 'POST',
      path: '/settings/restore',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const result = await restoreLastGood({ root, env: process.env, ...coordinator() });
        ok(res, settingsPayload(result));
      },
    },
    {
      method: 'POST',
      path: '/settings/auto',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        ok(res, setAutoEnabled(root, body?.enabled !== false));
      },
    },
    {
      method: 'POST',
      path: '/settings/exceptions',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        ok(res, setAutoException(root, { path: body?.path, source: body?.source }));
      },
    },
    {
      method: 'POST',
      path: '/settings/recover',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        const result = await recoverSettings({
          root,
          env: process.env,
          confirm: body?.confirm === true,
          ...coordinator(),
        });
        ok(res, settingsPayload(result));
      },
    },
    {
      method: 'POST',
      path: '/settings/defaults',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        const base = body?.base && typeof body.base === 'object' ? body.base : {};
        const result = await applySettingsIntent({
          root,
          env: process.env,
          kind: 'defaults',
          intent: {},
          expectedRevision: body?.expectedRevision ?? base.revision,
          expectedConfigHash: body?.expectedConfigHash ?? base.hash,
          origin: 'auto',
          auto: true,
          ...coordinator(),
        });
        ok(res, settingsPayload(result));
      },
    },
    {
      method: 'POST',
      path: '/settings/policy-pack',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is required');
        const body = await readJson(req);
        const base = body?.base && typeof body.base === 'object' ? body.base : {};
        const result = await applySettingsIntent({
          root,
          env: process.env,
          kind: 'policyPack',
          intent: { policyPack: body?.policyPack ?? null },
          expectedRevision: body?.expectedRevision ?? base.revision,
          expectedConfigHash: body?.expectedConfigHash ?? base.hash,
          origin: 'panel',
          auto: true,
          ...coordinator(),
        });
        ok(res, settingsPayload(result));
      },
    },
    {
      method: 'GET',
      path: '/config/preview',
      handler: async (req, res, url) => {
        let context;
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        if (transport?.previewConfig) {
          ok(res, { ...transport.previewConfig(context), auto: root ? settingsStatus(root, { recover: false }) : null });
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
          auto: root ? settingsStatus(root, { recover: false }) : null,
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
        if (!root) throw new Error('data root is not resolved; cannot apply policy');
        const body = await readJson(req);
        const payload = await withSettingsLock(root, async () => {
          const priorLock = snapshotPolicyLock(root);
          const result = await applyPolicyChange({
            root,
            env: process.env,
            changes: body,
            expectedRevision: body?.expectedRevision,
            expectedConfigHash: body?.expectedConfigHash,
            updateLock: body?.updateLock === true,
          });
          const next = { ...result };
          delete next.previous;
          delete next.previousLock;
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
          return next;
        });
        ok(res, payload);
      },
    },
    {
      method: 'POST',
      path: '/reload',
      handler: async (req, res) => {
        if (!transport?.reload) throw new Error('config reload is unavailable (runtime is not attached)');
        const result = await transport.reload({ reason: 'panel' });
        logger?.info?.(`[wings] config reload: ${result.changed ? 'changed' : 'unchanged'} (${result.diff.length})`);
        ok(res, { ...result, auto: root ? settingsStatus(root, { recover: false }) : null });
      },
    },
    {
      method: 'GET',
      path: '/arm',
      handler: async (req, res) => {
        if (!arm) throw new Error('arm switch is unavailable (data root is not resolved)');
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
        if (!arm) throw new Error('arm switch is unavailable (data root is not resolved)');
        const body = await readJson(req);
        const next = body?.on ?? !arm.armed;
        const automatic = autoEnabled();
        await applyIntent('arm', { armed: Boolean(next) }, { auto: automatic, origin: automatic ? 'panel' : 'manual' });
        if (typeof transport?.reload !== 'function' && typeof arm.reload === 'function') await arm.reload();
        logger?.info?.(`[wings] arm mode ${arm.armed ? 'ON' : 'OFF'}`);
        ok(res, { armed: arm.armed, section: armSection.registered === true, file: arm.file });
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
            for (const key of ['expectedRevision', 'expectedConfigHash', 'updateLock', 'context', 'base', 'goal']) delete patch[key];
          }
          if (patch) {
            if (!root) throw new Error('gate config unavailable (root not resolved)');
            const result = await applyIntent('gate', { gate: patch, updateLock: body.updateLock === true }, {
              auto: false,
              origin: 'manual',
              expectedRevision: body.expectedRevision ?? body?.base?.revision,
              expectedConfigHash: body.expectedConfigHash ?? body?.base?.hash,
            });
            const snapshot = resolveEffectiveConfig({ root, pluginRoot: PLUGIN_ROOT, env: process.env, audit: base?.audit });
            const plan = planPolicy({ root, env: process.env, context: body?.context && typeof body.context === 'object' ? body.context : {} });
            const gateSummary = liveTransport.gate?.summary?.() ?? snapshot.gate.summary;
            ok(res, { updated: true, gate: gateSummary, plan, policyLock: snapshot.policyLock ?? null, warnings: snapshot.warnings ?? [], after: result.after });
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
        if (!arm) throw new Error('policy configuration is unavailable (data root is not resolved)');
        const body = await readJson(req);
        const policy = body?.policy ?? body;
        await applyIntent('policy', { policy }, { auto: false, origin: 'manual' });
        if (typeof transport?.reload !== 'function' && typeof arm.reload === 'function') await arm.reload();
        ok(res, { armed: arm.armed, policy: arm.policy, scope: 'global-chat-completions', file: arm.file });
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
          const result = await applyIntent('preset-delete', { name }, {
            auto: false,
            origin: 'manual',
            expectedRevision: body?.expectedRevision ?? body?.base?.revision,
            expectedConfigHash: body?.expectedConfigHash ?? body?.base?.hash,
          });
          if (typeof transport?.reload !== 'function') liveTransport.refreshPreset?.();
          const active = liveTransport.preset ?? summarizePreset(loadPreset(liveTransport.preset?.name ?? DEFAULT_PRESET, { root }));
          ok(res, { name, removed: Boolean(result.preset?.removed), active, items: listPresets({ root }), editableDir: presetDir(root) });
          return;
        }
        if (action === 'select') {
          const automatic = autoEnabled();
          await applyIntent('preset-select', { name: name || DEFAULT_PRESET }, {
            auto: automatic,
            origin: automatic ? 'panel' : 'manual',
            expectedRevision: body?.expectedRevision ?? body?.base?.revision,
            expectedConfigHash: body?.expectedConfigHash ?? body?.base?.hash,
          });
          liveTransport.refreshPreset?.();
          const next = liveTransport.preset ?? summarizePreset(loadPreset(name || DEFAULT_PRESET, { root }));
          ok(res, { active: next, items: listPresets({ root }) });
          return;
        }
        await applyIntent('preset-save', { name, text: body?.text, mode: body?.mode }, {
          auto: body?.auto === true,
          origin: body?.auto === true ? 'panel' : 'manual',
          expectedRevision: body?.expectedRevision ?? body?.base?.revision,
          expectedConfigHash: body?.expectedConfigHash ?? body?.base?.hash,
        });
        liveTransport.refreshPreset?.();
        const saved = summarizePreset(loadPreset(name, { root }));
        ok(res, { saved, items: listPresets({ root }) });
      },
    },
  ];
}
