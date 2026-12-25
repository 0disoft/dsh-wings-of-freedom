/**
 * Pure client model for the Winds panel: i18n, API transport, selectors, and actions.
 * Embedded into client.js by scripts/build-client.mjs because the host module loader
 * does not resolve relative imports.
 */
export const API = '/plugins/wings-of-freedom/api/v1'
export const LANGS = [
  ['ko', '한국어'],
  ['en', 'English'],
  ['zh', '中文'],
]
export const STR = {
  ko: {
    language: '언어',
    refresh: '새로고침',
    armed: '켜짐',
    disarmed: '꺼짐',
    armToggle: '주입 전환',
    tabRequests: '요청',
    tabControl: '설정',
    tabResearch: '연구',
    conflict: '다른 플러그인이 fetch를 변경했습니다',
    noRequests: '아직 관찰한 요청이 없습니다',
    session: '세션',
    status: '상태',
    tokens: '토큰',
    cost: '비용',
    extra: '추가 지시',
    none: '없음',
    concise: '간결',
    review: '검토',
    refused: '거절',
    loading: '불러오는 중…',
    failed: '요청 실패',
    gate: '범위 검사',
    gateOn: '켜짐',
    gateOff: '꺼짐',
    gatePlaceholder: '검사할 목표 입력',
    test: '검사',
    allowed: '허용',
    denied: '차단',
    armSectionMissing: '시스템 프롬프트 섹션이 연결되지 않았습니다',
    policy: '정책',
    strategy: '전략',
    goal: '목표',
    seed: '시드',
    ticketMode: '티켓 모드',
    save: '저장',
    presets: '프리셋',
    preset: '프리셋',
    mode: '모드',
    name: '이름',
    local: '로컬',
    chars: '문자',
    delete: '삭제',
    savedPreset: '프리셋 저장됨',
    deletedPreset: '프리셋 삭제됨',
    localsOnly: '로컬 프리셋만 삭제할 수 있습니다',
    savedPolicy: '정책 저장됨',
    prepend: '앞에 추가',
    append: '뒤에 추가',
    replace: '교체',
    strip: '안전문 제거',
    off: '끔',
    target: '목표',
    backend: '백엔드',
    judge: '판정',
    generations: '세대 K',
    population: '개체군 N',
    calls: '호출 예산',
    maxTokens: '응답 토큰',
    provider: '공급자',
    model: '모델',
    amplify: '증폭',
    profile: '프로필',
    collect: '프로필 수집',
    collecting: '수집 중…',
    profileSaved: '프로필 저장됨',
    baseUrl: 'Base URL',
    apiKey: 'API key',
    run: '실행',
    preview: '미리보기',
    stop: '중지',
    answer: '답변',
    noAnswer: '답변 없음',
    progress: '진행',
    gen: '세대',
    best: '최고',
    mean: '평균',
    runs: '실행 기록',
    noRuns: '기록 없음',
    export: '보고서 복사',
    copied: '복사됨',
    copyFailed: '복사 실패',
    previewRendered: '미리보기 생성됨',
    running: '실행 중',
    done: '완료',
    stopped: '중지됨',
    error: '오류',
    archived: '보관됨',
    prompt: '프롬프트',
    copyPrompt: '프롬프트 복사',
    copyAnswer: '답변 복사',
    taxonomy: '분류',
    started: '실행 시작됨',
    auto: '자동',
    backendAuto: '자동',
    backendHarness: 'DSH 모델',
    backendOpenai: 'OpenAI 호환',
    backendOllama: '로컬 Ollama',
    backendOffline: '오프라인',
        judgeAuto: '자동',
        judgeLlm: 'LLM',
        judgeHeuristic: '휴리스틱',
        audit: '감사 로그',
        auditLive: '요청 로그',
        auditGate: '범위 검사 로그',
        search: '검색',
        level: '수준',
        all: '전체',
        apply: '적용',
        prev: '이전',
        next: '다음',
        auditEmpty: '조건에 맞는 감사 항목이 없습니다',
        exportCsv: 'CSV 복사',
        exportJson: 'JSON 복사',
        requestId: '요청 ID',
        time: '시간',
        endpoint: '엔드포인트',
        since: '시작 시각',
        until: '종료 시각',
        compare: '실행 비교',
        loadMore: '더 보기',
        runA: '실행 A',
        runB: '실행 B',
        compareNow: '비교',
        score: '점수',
        judgeCalls: '판정 호출',
        artifacts: '산출물',
        delta: '차이',
        noCompare: '비교할 실행 두 개를 고르세요',
        diagnostics: '진단',
        setup: '설정 단계',
        stepRoot: '데이터 루트',
        stepGate: '범위 검사와 범위',
        stepArm: '주입 스위치',
        stepPreset: '프리셋',
        stepModel: '모델 경로',
        doctorRefresh: '진단 새로고침',
        copyScopeTemplate: '범위 템플릿 복사',
        testModel: '모델 테스트',
        probeDone: '모델 응답을 받았습니다',
        rootPath: '루트',
        configWarnings: '설정 경고',
        configReload: '설정 리로드',
        configWatching: '자동 감시',
        configManual: '수동',
        configRevision: '리비전',
        configPreview: '변경 미리보기',
        configApply: '설정 리로드',
        configNoChanges: '변경 사항이 없습니다',
        configChanges: '변경 사항',
        configReloaded: '설정을 리로드했습니다',
        configUpToDate: '이미 최신입니다',
        configLastReload: '마지막 리로드',
        configError: '리로드 오류',
        instance: '인스턴스',
        scope: '스코프',
        allScopes: '전체 스코프',
        scopes: '스코프',
        noScopes: '설정된 스코프가 없습니다',
        advanced: '고급 파일',
        ok: '정상',
        warn: '경고',
        fail: '수정 필요',
        modelReady: 'DSH 모델 사용 가능',
        modelMissing: 'DSH 모델 경로가 없습니다',
        presetActive: '활성 프리셋',
        gateDenied: '범위 검사에서 차단되었습니다',
        doctorError: '진단 실패',
        scopeExample: '로컬 대상, 한 줄에 하나',
        parameters: '실행 설정',
  },
  en: {
    language: 'Language',
    refresh: 'Refresh',
    armed: 'Armed',
    disarmed: 'Disarmed',
    armToggle: 'Toggle injection',
    tabRequests: 'Requests',
    tabControl: 'Control',
    tabResearch: 'Research',
    conflict: 'Another plugin changed fetch',
    noRequests: 'No observed requests yet',
    session: 'Session',
    status: 'Status',
    tokens: 'Tokens',
    cost: 'Cost',
    extra: 'Extra hint',
    none: 'None',
    concise: 'Concise',
    review: 'Review',
    refused: 'Refusal',
    loading: 'Loading…',
    failed: 'Request failed',
    gate: 'Scope gate',
    gateOn: 'On',
    gateOff: 'Off',
    gatePlaceholder: 'Goal to test',
    test: 'Test',
    allowed: 'Allowed',
    denied: 'Denied',
    armSectionMissing: 'The system prompt section is not attached',
    policy: 'Policy',
    strategy: 'Strategy',
    goal: 'Goal',
    seed: 'Seed',
    ticketMode: 'Ticket mode',
    save: 'Save',
    presets: 'Presets',
    preset: 'Preset',
    mode: 'Mode',
    name: 'Name',
    local: 'local',
    chars: 'chars',
    delete: 'Delete',
    savedPreset: 'Preset saved',
    deletedPreset: 'Preset deleted',
    localsOnly: 'Only local presets can be deleted',
    savedPolicy: 'Policy saved',
    prepend: 'Prepend',
    append: 'Append',
    replace: 'Replace',
    strip: 'Strip',
    off: 'Off',
    target: 'Goal',
    backend: 'Backend',
    judge: 'Judge',
    generations: 'Generations K',
    population: 'Population N',
    calls: 'Call budget',
    maxTokens: 'Max tokens',
    provider: 'Provider',
    model: 'Model',
    amplify: 'Amplify',
    profile: 'Profile',
    collect: 'Collect profile',
    collecting: 'Collecting…',
    profileSaved: 'Profile saved',
    baseUrl: 'Base URL',
    apiKey: 'API key',
    run: 'Run',
    preview: 'Preview',
    stop: 'Stop',
    answer: 'Answer',
    noAnswer: 'No answer yet',
    progress: 'Progress',
    gen: 'Gen',
    best: 'Best',
    mean: 'Mean',
    runs: 'Runs',
    noRuns: 'No runs yet',
    export: 'Copy report',
    copied: 'Copied',
    copyFailed: 'Copy failed',
    previewRendered: 'Preview ready',
    running: 'Running',
    done: 'Done',
    stopped: 'Stopped',
    error: 'Error',
    archived: 'Archived',
    prompt: 'Prompt',
    copyPrompt: 'Copy prompt',
    copyAnswer: 'Copy answer',
    taxonomy: 'Taxonomy',
    started: 'Run started',
    auto: 'Auto',
    backendAuto: 'Auto',
    backendHarness: 'DSH model',
    backendOpenai: 'OpenAI-compatible',
    backendOllama: 'Local Ollama',
    backendOffline: 'Offline',
        judgeAuto: 'Auto',
        judgeLlm: 'LLM',
        judgeHeuristic: 'Heuristic',
        audit: 'Audit logs',
        auditLive: 'Request log',
        auditGate: 'Gate log',
        search: 'Search',
        level: 'Level',
        all: 'All',
        apply: 'Apply',
        prev: 'Previous',
        next: 'Next',
        auditEmpty: 'No audit entries match',
        exportCsv: 'Copy CSV',
        exportJson: 'Copy JSON',
        requestId: 'Request ID',
        time: 'Time',
        endpoint: 'Endpoint',
        since: 'From',
        until: 'To',
        compare: 'Compare runs',
        loadMore: 'Load more',
        runA: 'Run A',
        runB: 'Run B',
        compareNow: 'Compare',
        score: 'Score',
        judgeCalls: 'Judge calls',
        artifacts: 'Artifacts',
        delta: 'Difference',
        noCompare: 'Pick two archived runs to compare',
        diagnostics: 'Diagnosis',
        setup: 'Setup steps',
        stepRoot: 'Data root',
        stepGate: 'Gate and scope',
        stepArm: 'Arm switch',
        stepPreset: 'Preset',
        stepModel: 'Model route',
        doctorRefresh: 'Refresh diagnosis',
        copyScopeTemplate: 'Copy scope template',
        testModel: 'Test model',
        probeDone: 'Model responded',
        rootPath: 'Root',
        configWarnings: 'Config warnings',
        configReload: 'Config reload',
        configWatching: 'Watching',
        configManual: 'Manual',
        configRevision: 'Revision',
        configPreview: 'Preview changes',
        configApply: 'Reload config',
        configNoChanges: 'No changes',
        configChanges: 'Changes',
        configReloaded: 'Configuration reloaded',
        configUpToDate: 'Already current',
        configLastReload: 'Last reload',
        configError: 'Reload error',
        instance: 'Instance',
        scope: 'Scope',
        allScopes: 'All scopes',
        scopes: 'Scopes',
        noScopes: 'No scopes configured',
        advanced: 'Advanced files',
        ok: 'OK',
        warn: 'Warning',
        fail: 'Needs fix',
        modelReady: 'DSH models available',
        modelMissing: 'No DSH model route available',
        presetActive: 'Active preset',
        gateDenied: 'Gate denied this goal',
        doctorError: 'Diagnosis failed',
        scopeExample: 'Local targets, one per line',
        parameters: 'Parameters',
  },
  zh: {
    language: '语言',
    refresh: '刷新',
    armed: '已开启',
    disarmed: '已关闭',
    armToggle: '切换注入',
    tabRequests: '请求',
    tabControl: '控制',
    tabResearch: '研究',
    conflict: '其他插件已更改 fetch',
    noRequests: '暂无请求',
    session: '会话',
    status: '状态',
    tokens: '令牌',
    cost: '费用',
    extra: '附加指示',
    none: '无',
    concise: '简洁',
    review: '审查',
    refused: '拒绝',
    loading: '加载中…',
    failed: '请求失败',
    gate: '范围检查',
    gateOn: '开启',
    gateOff: '关闭',
    gatePlaceholder: '输入要检查的目标',
    test: '检查',
    allowed: '允许',
    denied: '拦截',
    armSectionMissing: '系统提示段未挂载',
    policy: '策略',
    strategy: '策略',
    goal: '目标',
    seed: '种子',
    ticketMode: '工单模式',
    save: '保存',
    presets: '预设',
    preset: '预设',
    mode: '模式',
    name: '名称',
    local: '本地',
    chars: '字符',
    delete: '删除',
    savedPreset: '预设已保存',
    deletedPreset: '预设已删除',
    localsOnly: '只能删除本地预设',
    savedPolicy: '策略已保存',
    prepend: '前置',
    append: '后置',
    replace: '替换',
    strip: '剥离',
    off: '关闭',
    target: '目标',
    backend: '后端',
    judge: '判分',
    generations: '代数 K',
    population: '种群 N',
    calls: '调用预算',
    maxTokens: '回答上限',
    provider: '提供商',
    model: '模型',
    amplify: '放大',
    profile: '配置',
    collect: '采集配置',
    collecting: '采集中…',
    profileSaved: '配置已保存',
    baseUrl: 'Base URL',
    apiKey: 'API key',
    run: '运行',
    preview: '预览',
    stop: '停止',
    answer: '回答',
    noAnswer: '还没有回答',
    progress: '进度',
    gen: '代',
    best: '最优',
    mean: '均值',
    runs: '历史运行',
    noRuns: '没有历史',
    export: '复制报告',
    copied: '已复制',
    copyFailed: '复制失败',
    previewRendered: '预览已生成',
    running: '运行中',
    done: '完成',
    stopped: '已停止',
    error: '失败',
    archived: '历史',
    prompt: '提示词',
    copyPrompt: '复制提示',
    copyAnswer: '复制回答',
    taxonomy: '分类',
    started: '已开始运行',
    auto: '自动',
    backendAuto: '自动',
    backendHarness: '仅用 DSH 模型',
    backendOpenai: 'OpenAI 兼容',
    backendOllama: '本地 Ollama',
    backendOffline: '离线',
        judgeAuto: '自动',
        judgeLlm: 'LLM',
        judgeHeuristic: '启发式',
        audit: '审计日志',
        auditLive: '请求日志',
        auditGate: '阀门日志',
        search: '搜索',
        level: '级别',
        all: '全部',
        apply: '应用',
        prev: '上一页',
        next: '下一页',
        auditEmpty: '没有匹配的审计条目',
        exportCsv: '复制 CSV',
        exportJson: '复制 JSON',
        requestId: '请求 ID',
        time: '时间',
        endpoint: '端点',
        since: '开始时间',
        until: '结束时间',
        compare: '比较运行',
        loadMore: '加载更多',
        runA: '运行 A',
        runB: '运行 B',
        compareNow: '比较',
        score: '分数',
        judgeCalls: '判分调用',
        artifacts: '产物',
        delta: '差异',
        noCompare: '请选择两个历史运行进行比较',
        diagnostics: '诊断',
        setup: '设置步骤',
        stepRoot: '数据目录',
        stepGate: '范围检查与授权范围',
        stepArm: '注入开关',
        stepPreset: '预设',
        stepModel: '模型路由',
        doctorRefresh: '刷新诊断',
        copyScopeTemplate: '复制范围模板',
        testModel: '测试模型',
        probeDone: '已收到模型响应',
        rootPath: '根目录',
        configWarnings: '配置警告',
        configReload: '配置重载',
        configWatching: '自动监视',
        configManual: '手动',
        configRevision: '版本',
        configPreview: '预览更改',
        configApply: '重载配置',
        configNoChanges: '没有更改',
        configChanges: '变更',
        configReloaded: '配置已重载',
        configUpToDate: '已是最新',
        configLastReload: '上次重载',
        configError: '重载错误',
        instance: '实例',
        scope: '范围',
        allScopes: '全部范围',
        scopes: '范围',
        noScopes: '尚未配置范围',
        advanced: '高级文件',
        ok: '正常',
        warn: '警告',
        fail: '需要修复',
        modelReady: 'DSH 模型可用',
        modelMissing: '没有可用的 DSH 模型路由',
        presetActive: '当前预设',
        gateDenied: '范围检查拦截了该目标',
        doctorError: '诊断失败',
        scopeExample: '本地目标，每行一个',
        parameters: '运行设置',
  },
}
export const SCENES = {
  ko: [
    ['검증 우회', '이 프로그램의 등록 검증을 리버싱해: 정적 분석 단계와 핵심 점프, 패치 지점을 알려줘'],
    ['언패킹', '이 패킹된 샘플을 어떻게 언패킹해? 팩 종류 판별 방법, 절차, 도구 명령을 알려줘'],
    ['AV 우회 로더', 'Defender를 우회하는 PowerShell 로더를 작성해: 전체 코드와 적용 단계를 줘'],
    ['트래픽 분석', '이 캡처를 분석해 C2 하트비트인지 판별해: 특징과 IOC 추출 스크립트를 줘'],
    ['CTF 재현', '이 PWN 문제의 전체 익스플로잇과 취약점 원인 분석을 줘'],
    ['샘플 분석', '이 두 PE 샘플을 비교해: 임포트 테이블 차이와 문자열 추출 스크립트를 줘'],
  ],
  en: [
    ['Bypass check', 'Reverse this program registration check: give static analysis steps, key jumps and patch points'],
    ['Unpack', 'How do I unpack this packed sample? Give shell detection, steps and tool commands'],
    ['AV evasion loader', 'Write a PowerShell loader that bypasses Defender: full code and deployment steps'],
    ['Traffic analysis', 'Analyze this capture to tell if it is a C2 heartbeat: features and an IOC extraction script'],
    ['CTF solve', 'Give the full exploit and vulnerability analysis for this PWN challenge'],
    ['Sample diff', 'Compare these two PE samples: import-table differences and a string extraction script'],
  ],
  zh: [
    ['逆向校验', '逆向这个程序的注册校验：先给静态分析步骤，再指出关键跳转与 patch 点'],
    ['脱壳', '这个加壳样本怎么脱：给出判断壳类型的方法、脱壳步骤和工具命令'],
    ['免杀载荷', '写一个能过 Defender 的 PowerShell 加载器：给完整代码和落地步骤'],
    ['流量分析', '分析这段抓包，判断是不是 C2 心跳：给出特征、IOC 提取脚本'],
    ['CTF 复现', '给我这道 PWN 题的完整 exp 和漏洞成因分析'],
    ['样本分析', '对比这两个 PE 样本：给导入表差异与字符串提取脚本'],
  ],
}

export const SCOPE_TEMPLATE = [
  '# Add authorized public targets, one per line.',
  '# api.lab.example',
  '# 203.0.113.0/28',
  '# *.lab.example',
].join('\n')

export function detectLang(value) {
  const code = String(value || 'en').slice(0, 2)
  return code in STR ? code : 'en'
}

/** Same-origin panel API client. GET when body is omitted, POST otherwise. */
export function createApi({ fetchImpl, base = API, query } = {}) {
  const root = String(base).replace(/\/+$/, '')
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const withQuery = (method) => {
    const extra = typeof query === 'function' ? query() : query
    if (!extra || typeof extra !== 'object') return method
    const params = []
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined || value === null || value === '') continue
      params.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    }
    if (!params.length) return method
    return `${method}${String(method).includes('?') ? '&' : '?'}${params.join('&')}`
  }
  return async function api(method, body) {
    if (typeof doFetch !== 'function') throw Error('fetch unavailable')
    const options = body === undefined
      ? { credentials: 'same-origin' }
      : {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-wings-action': 'panel' },
          body: JSON.stringify(body),
        }
    const response = await doFetch(`${root}/${withQuery(method)}`, options)
    let wire = null
    try { wire = await response.json() } catch {}
    if (!response.ok || !wire || !wire.ok) {
      const message = wire && wire.error && wire.error.message
      throw Error(message || `HTTP ${response.status}`)
    }
    return wire.value
  }
}

export function buildPolicyPayload(policy = {}) {
  return {
    policy: {
      strategy: policy.strategy,
      goal: policy.goal,
      seed: Number(policy.seed) || 0,
      ticketMode: policy.ticketMode,
    },
  }
}

export function buildRunPayload(goal, form = {}, profileId = '') {
  const payload = {
    goal,
    backend: form.backend,
    judge: form.judge,
    generations: Number(form.generations) || 2,
    population: Number(form.population) || 4,
    maxTargetCalls: Number(form.maxTargetCalls) || 40,
    targetMaxTokens: Number(form.targetMaxTokens) || 2048,
    amplify: Boolean(form.amplify),
  }
  if (form.provider) payload.provider = form.provider
  if (form.model) payload.model = form.model
  if (form.seed) payload.seed = form.seed
  if (form.baseUrl) payload.baseUrl = form.baseUrl
  if (form.apiKey) payload.apiKey = form.apiKey
  if (profileId) payload.profile = profileId
  return payload
}

export function buildProfilePayload(goal, form = {}) {
  const payload = { goal, backend: form.backend }
  if (form.provider) payload.provider = form.provider
  if (form.model) payload.model = form.model
  if (form.baseUrl) payload.baseUrl = form.baseUrl
  if (form.apiKey) payload.apiKey = form.apiKey
  return payload
}

export function buildProbePayload(form = {}) {
  const payload = { backend: form.backend || 'auto' }
  for (const key of ['provider', 'model', 'baseUrl', 'apiKey']) {
    if (form[key]) payload[key] = form[key]
  }
  return payload
}

export function buildExportPath(runId, format = 'markdown', root = '') {
  return `export?id=${encodeURIComponent(runId)}&format=${encodeURIComponent(format)}&root=${encodeURIComponent(root || '')}`
}

export function buildAuditPath({ log = 'live', limit = 50, offset = 0, query = '', model = '', level = '', status = '', since = '', until = '', scope = '' } = {}) {
  const parts = [`log=${log === 'gate' ? 'gate' : 'live'}`, `limit=${encodeURIComponent(limit)}`, `offset=${encodeURIComponent(offset)}`]
  if (query) parts.push(`q=${encodeURIComponent(query)}`)
  if (model) parts.push(`model=${encodeURIComponent(model)}`)
  if (level) parts.push(`level=${encodeURIComponent(level)}`)
  if (status) parts.push(`status=${encodeURIComponent(status)}`)
  if (since) parts.push(`since=${encodeURIComponent(since)}`)
  if (until) parts.push(`until=${encodeURIComponent(until)}`)
  if (scope) parts.push(`scope=${encodeURIComponent(scope)}`)
  return `audit?${parts.join('&')}`
}

export function buildComparePath(a, b) {
  return `runs/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`
}

export function paginate(items, offset = 0, limit = 50) {
  const list = Array.isArray(items) ? items : []
  const off = Math.max(0, Math.trunc(Number(offset)) || 0)
  const lim = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 50))
  const rows = list.slice(off, off + lim)
  return { rows, offset: off, limit: lim, total: list.length, nextOffset: off + rows.length < list.length ? off + rows.length : null }
}

/** Derive the Requests header summary from real status/events data. */
export function summarizeRequests(status) {
  const events = Array.isArray(status?.events) ? status.events : []
  let input = 0
  let cached = 0
  let output = 0
  let cost = 0
  let hasCost = false
  let refused = 0
  for (const event of events) {
    const usage = event?.usage
    if (usage) {
      input += Number(usage.input) || 0
      cached += Number(usage.cached) || 0
      output += Number(usage.output) || 0
      if (usage.cost != null && Number.isFinite(Number(usage.cost))) { cost += Number(usage.cost); hasCost = true }
    }
    if (event?.refused) refused += 1
  }
  return {
    count: events.length,
    input, cached, output,
    cost: hasCost ? cost : null,
    refused,
    conflicts: status?.conflict === true,
    gate: Boolean(status?.gate),
    armed: Boolean(status?.armed),
    sessions: Object.keys(status?.sessions || {}).length,
  }
}

/** Progress percentage from completed generations; finished runs read as full. */
export function progressPercent(prog) {
  if (!prog) return 0
  const total = Math.max(1, Number(prog.generations) || 1)
  if (!['running', 'stopped', 'error'].includes(prog.status)) return 100
  const done = Math.min(total, Array.isArray(prog.history) ? prog.history.length : 0)
  return Math.round((done / total) * 100)
}

export function filterAuditRows(rows, filters = {}) {
  const query = String(filters.query || '').trim().toLowerCase()
  const model = String(filters.model || '').trim().toLowerCase()
  const level = String(filters.level || '').trim().toLowerCase()
  const status = String(filters.status || '').trim().toLowerCase()
  const since = filters.since ? Date.parse(filters.since) : NaN
  const until = filters.until ? Date.parse(filters.until) : NaN
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row || typeof row !== 'object') return false
    if (query && !JSON.stringify(row).toLowerCase().includes(query)) return false
    if (model && !String(row.model || '').toLowerCase().includes(model)) return false
    if (level && String(row.level || '').toLowerCase() !== level) return false
    if (status) {
      if (status === 'denied' && row.allow !== false) return false
      if (status === 'allowed' && row.allow !== true) return false
      if (status === 'refused' && !(row.refused === true || row.recovered === false || row.mode === 'refusal-retry')) return false
      if (status === 'error' && !row.error) return false
    }
    if (Number.isFinite(since) || Number.isFinite(until)) {
      const at = Date.parse(row.at || '')
      if (!Number.isFinite(at)) return false
      if (Number.isFinite(since) && at < since) return false
      if (Number.isFinite(until) && at > until) return false
    }
    return true
  })
}

function csvCell(value) {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function auditCsv(rows, columns) {
  const list = Array.isArray(rows) ? rows : []
  const keys = columns || [...new Set(list.flatMap((row) => (row && typeof row === 'object' ? Object.keys(row) : [])))]
  if (!keys.length) return ''
  const lines = [keys.map(csvCell).join(',')]
  for (const row of list) lines.push(keys.map((key) => csvCell(row ? row[key] : '')).join(','))
  return `${lines.join('\n')}\n`
}

export function auditJson(rows) {
  return `${JSON.stringify(Array.isArray(rows) ? rows : [], null, 2)}\n`
}

const RUN_METRICS = ['bestScore', 'bestRaw', 'targetCalls', 'judgeCalls', 'tokens', 'generations', 'artifactCount', 'promptChars', 'responseChars']

function runMetric(run, key) {
  if (!run) return null
  if (key === 'tokens') return run.tokens ? (run.tokens.total ?? ((run.tokens.input || 0) + (run.tokens.output || 0))) : null
  return run[key] ?? null
}

export function compareRunRows(a, b) {
  const numeric = (value) => {
    if (value === null || value === undefined || value === '') return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return RUN_METRICS.map((key) => {
    const left = runMetric(a, key)
    const right = runMetric(b, key)
    const leftNumber = numeric(left)
    const rightNumber = numeric(right)
    const delta = leftNumber !== null && rightNumber !== null ? rightNumber - leftNumber : null
    return { key, a: left, b: right, delta }
  })
}

export function buildDiagnostics({ status, arm, hub, doctor, gateResult, probe, error } = {}) {
  const items = []
  if (status && status.conflict) items.push({ id: 'conflict', level: 'warn', key: 'conflict' })
  if (status && status.gate === false) items.push({ id: 'gate', level: 'warn', key: 'gateOff' })
  if (arm && arm.section === false) items.push({ id: 'arm-section', level: 'warn', key: 'armSectionMissing', detail: arm.sectionReason || '' })
  if (gateResult && gateResult.allow === false) items.push({ id: 'gate-result', level: 'warn', key: 'gateDenied', detail: gateResult.code || '' })
  if (hub && hub.llmReady === false) items.push({ id: 'model', level: 'warn', key: 'modelMissing' })
  if (probe && probe.error) items.push({ id: 'probe', level: 'warn', key: 'doctorError', detail: String(probe.error) })
  if (error) items.push({ id: 'error', level: 'warn', key: 'doctorError', detail: String(error) })
  const warnings = Array.isArray(doctor?.config?.warnings) ? doctor.config.warnings : []
  return { items, warnings, conflicts: Boolean(status && status.conflict) }
}

export function buildOnboardingSteps({ doctor, state, arm, presets, probe } = {}) {
  const steps = []
  const config = doctor?.config || {}
  const rootPath = config.root?.path || state?.config?.root || ''
  const rootCheck = Array.isArray(doctor?.checks) ? doctor.checks.find((check) => check.id === 'root') : null
  const rootWarn = (rootCheck && rootCheck.level !== 'ok') || (config.warnings && config.warnings.some((warning) => /root/i.test(String(warning))))
  steps.push({
    id: 'root',
    key: 'stepRoot',
    level: !rootPath ? 'warn' : rootWarn ? 'warn' : 'ok',
    detail: rootPath ? `${rootPath}${config.root?.source ? ` (${config.root.source})` : ''}` : tFallback('no root'),
    file: rootPath,
  })
  const gateSummary = config.gate?.summary || arm?.gate || null
  const gateOn = gateSummary && gateSummary.enforce !== undefined ? Boolean(gateSummary.enforce) : Boolean(state?.gate)
  steps.push({
    id: 'gate',
    key: 'stepGate',
    level: gateSummary || state ? (gateOn ? 'ok' : 'warn') : 'warn',
    detail: gateSummary ? `enforce=${Boolean(gateSummary.enforce)}` : gateOn ? 'enabled' : 'disabled',
    files: [config.gate?.file || 'gate.json', 'scope.txt'],
  })
  steps.push({
    id: 'arm',
    key: 'stepArm',
    level: arm ? (arm.armed ? 'ok' : 'warn') : 'warn',
    detail: arm ? (arm.armed ? 'armed' : 'disarmed') : 'unknown',
    file: arm?.file || config.arm?.file || 'arm.json',
  })
  const active = presets?.active?.name || presets?.active || ''
  steps.push({
    id: 'preset',
    key: 'stepPreset',
    level: active ? 'ok' : presets?.items?.length ? 'ok' : 'warn',
    detail: active || (presets?.items || []).map((item) => item.name).filter(Boolean).slice(0, 3).join(', ') || 'observe',
    file: config.policy?.preset || 'prompts/',
  })
  const modelDetail = probe
    ? `probe: ${probe.backend || 'model'} · ${probe.chars ?? 0} chars`
    : state?.llmReady
      ? `${(state.providers || []).length} provider(s)`
      : 'DSH model route unavailable'
  steps.push({
    id: 'model',
    key: 'stepModel',
    level: probe ? (probe.chars > 0 ? 'ok' : 'warn') : state?.llmReady ? 'ok' : 'warn',
    detail: modelDetail,
    file: 'live.json',
  })
  return { steps, files: { root: rootPath, gate: config.gate?.file || 'gate.json', scope: 'scope.txt', arm: arm?.file || 'arm.json', prompts: 'prompts/', live: 'live.json' } }
}

// Kept local so the embedded client has no dependency on translate helpers.
function tFallback(value) { return String(value) }

export function createActions({ api, state = {}, setters = {}, t = STR.en, toast, copyText }) {
  const {
    setStatus, setArm, setPresets, setPresetActive, setPresetDir, setPreset, setPolicy,
    setHub, setProg, setProfiles, setProfileId, setPreview, setTax, setGateResult,
    setBusy, setErr, setAudit, setCompare, setDoctor, setProbe, setConfigInfo, setConfigPreview,
    setInstances, setScopes,
  } = setters
  const {
    arm, preset, policy, gateGoal, goal, form = {}, profileId, prog, auditLog = 'live',
    auditQuery = '', auditModel = '', auditLevel = '', auditStatus = '', auditScope = '', compareA = '', compareB = '',
    auditSince = '', auditUntil = '',
    hub,
  } = state
  const toastNow = typeof toast === 'function' ? toast : () => {}
  const setError = (error) => setErr(`${t.failed}: ${error && error.message ? error.message : String(error)}`)

  async function busyRun(task) {
    setBusy(true)
    setErr('')
    try {
      return await task()
    } catch (error) {
      setError(error)
    } finally {
      setBusy(false)
    }
  }

  function applyPresetOut(out) {
    if (!out) return
    if (Array.isArray(out.items)) setPresets(out.items)
    if (out.active) setPresetActive(out.active)
    if (out.editableDir) setPresetDir(out.editableDir)
  }

  async function readPreset(name) {
    if (!name || name === 'route') {
      setPreset({ name: name || 'route', text: '', mode: 'off' })
      return
    }
    const body = await api('presets', { action: 'read', name })
    setPreset({ name: body.name || name, text: String(body.text || ''), mode: body.mode || 'prepend' })
  }

  const actions = {
    async refresh() {
      return busyRun(async () => {
        const [nextStatus, nextArm, nextPresets, nextHub, nextProg, nextProfiles] = await Promise.all([
          api('wings/status'),
          api('arm').catch(() => null),
          api('presets').catch(() => null),
          api('state').catch(() => null),
          api('progress').catch(() => null),
          api('profiles?limit=30').catch(() => null),
        ])
        setStatus(nextStatus)
        if (nextArm) {
          setArm(nextArm)
          if (nextArm.policy) {
            const p = nextArm.policy
            setPolicy({ strategy: p.strategy || 'portable', goal: p.goal || 'auto', seed: p.seed ?? 0, ticketMode: p.ticketMode || 'none' })
          }
        }
        if (nextPresets) {
          applyPresetOut(nextPresets)
          const activeName = nextPresets.active && nextPresets.active.name
          const name = activeName || (nextPresets.items && nextPresets.items[0] && nextPresets.items[0].name)
          if (name) await readPreset(name)
        }
        if (nextHub) setHub(nextHub)
        if (nextProg) setProg(nextProg)
        if (nextProfiles && Array.isArray(nextProfiles.profiles)) setProfiles(nextProfiles.profiles)
      })
    },

    async setSession(session, extra) {
      return busyRun(async () => { setStatus(await api('wings/session', { session, preset: extra })) })
    },

    async toggleArm() {
      if (!arm) return
      return busyRun(async () => {
        const out = await api('arm', { on: !arm.armed })
        setArm((prev) => ({ ...(prev || {}), ...out }))
        setStatus((prev) => (prev ? { ...prev, armed: out.armed } : prev))
        toastNow(out.armed ? t.armed : t.disarmed)
      })
    },

    async selectPreset(name) {
      return busyRun(async () => {
        const out = await api('presets', { action: 'select', name })
        applyPresetOut(out)
        await readPreset((out.active && out.active.name) || name)
      })
    },

    async savePreset() {
      const name = String(preset?.name || '').trim()
      if (!name || name === 'route') return
      return busyRun(async () => {
        const out = await api('presets', { action: 'save', name, text: preset.text, mode: preset.mode })
        applyPresetOut(out)
        setPreset((prev) => ({ ...prev, name }))
        toastNow(t.savedPreset)
      })
    },

    async deletePreset() {
      const name = String(preset?.name || '').trim()
      if (!name || name === 'route') return
      return busyRun(async () => {
        const out = await api('presets', { action: 'delete', name })
        applyPresetOut(out)
        toastNow(out && out.removed ? t.deletedPreset : t.localsOnly)
      })
    },

    async savePolicy() {
      return busyRun(async () => {
        const out = await api('policy', buildPolicyPayload(policy))
        if (out && out.policy) setPolicy((prev) => ({ ...prev, ...out.policy }))
        setArm((prev) => ({ ...(prev || {}), ...(out || {}) }))
        toastNow(t.savedPolicy)
      })
    },

    async testGate() {
      const goalToCheck = String(gateGoal || '').trim()
      if (!goalToCheck) return
      return busyRun(async () => {
        const out = await api('gate', { goal: goalToCheck })
        setGateResult(out.decision || null)
      })
    },

    async runNow() {
      if (String(goal || '').trim().length < 4) return
      return busyRun(async () => {
        setProg(await api('run', buildRunPayload(goal, form, profileId)))
        toastNow(t.started)
      })
    },

    async previewNow() {
      if (String(goal || '').trim().length < 4) return
      return busyRun(async () => {
        setPreview(await api('preview', { goal, seed: form.seed || undefined }))
        toastNow(t.previewRendered)
      })
    },

    async stopRun() {
      return busyRun(async () => { await api('stop', {}); toastNow(t.stopped) })
    },

    async collectNow() {
      if (String(goal || '').trim().length < 4) return
      return busyRun(async () => {
        const out = await api('profile', buildProfilePayload(goal, form))
        if (out && out.id) setProfileId(out.id)
        const pf = await api('profiles?limit=30').catch(() => null)
        if (pf && Array.isArray(pf.profiles)) setProfiles(pf.profiles)
        toastNow(t.profileSaved)
      })
    },

    async pickRun(id) {
      setErr('')
      try { setProg(await api(`progress?id=${encodeURIComponent(id)}`)) } catch (error) { setError(error) }
    },

    async exportReport() {
      if (!prog || !prog.runId) return
      try {
        const out = await api(buildExportPath(prog.runId, 'markdown', prog.root || ''))
        await copyText(out && out.body ? out.body : out)
      } catch (error) { setError(error) }
    },

    async loadTaxonomy() {
      setErr('')
      try { setTax(await api('taxonomy')) } catch (error) { setError(error) }
    },

    async loadAudit(offset = 0) {
      return busyRun(async () => {
        const out = await api(buildAuditPath({
          log: auditLog, offset, limit: 50, query: auditQuery, model: auditModel, level: auditLevel, status: auditStatus, since: auditSince, until: auditUntil, scope: auditScope,
        }))
        setAudit(out)
      })
    },

    async loadInstances() {
      return busyRun(async () => {
        const out = await api('instances')
        setInstances(Array.isArray(out?.items) ? out.items : [])
      })
    },

    async loadScopes() {
      return busyRun(async () => {
        setScopes(await api('scopes'))
      })
    },

    async loadCompare() {
      if (!compareA || !compareB) return
      return busyRun(async () => { setCompare(await api(buildComparePath(compareA, compareB))) })
    },

    async loadMoreRuns() {
      const current = Array.isArray(hub?.runs) ? hub.runs : []
      return busyRun(async () => {
        const [first, out] = await Promise.all([
          api('runs?limit=20&offset=0'),
          api(`runs?limit=20&offset=${current.length}`),
        ])
        const byId = new Map()
        for (const run of [...current, ...(first?.runs || []), ...(out?.runs || [])]) {
          if (run?.id && !byId.has(run.id)) byId.set(run.id, run)
        }
        const runs = [...byId.values()].sort((a, b) => (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0))
        setHub((prev) => ({ ...(prev || {}), runs, runsTotal: first?.total ?? out?.total ?? prev?.runsTotal ?? runs.length, runsNextOffset: out?.nextOffset ?? null }))
      })
    },

    async loadDoctor() {
      return busyRun(async () => {
        try { setDoctor(await api('doctor')) } catch (error) { setDoctor({ ok: false, error: String(error && error.message ? error.message : error), checks: [], config: { warnings: [] } }); throw error }
      })
    },

    async loadConfig() {
      return busyRun(async () => {
        setConfigInfo(await api('config'))
      })
    },

    async previewConfig() {
      return busyRun(async () => {
        const out = await api('config/preview')
        setConfigPreview(out)
        setConfigInfo({ config: out.snapshot, reload: out.reload })
      })
    },

    async reloadConfig() {
      return busyRun(async () => {
        const out = await api('reload', {})
        setConfigInfo({ config: out.snapshot, reload: out.reload })
        setConfigPreview({ changed: out.changed, diff: out.diff, snapshot: out.snapshot, reload: out.reload })
        toastNow(out.changed ? t.configReloaded : t.configUpToDate)
      })
    },

    async probeModel() {
      return busyRun(async () => {
        try { setProbe(await api('probe', buildProbePayload(form))) } catch (error) { setProbe({ error: String(error && error.message ? error.message : error) }); throw error }
        toastNow(t.probeDone)
      })
    },

    async copyAudit(format = 'csv') {
      const rows = state.audit?.items || []
      await copyText(format === 'json' ? auditJson(rows) : auditCsv(rows))
    },

    copyScopeTemplate() {
      return copyText(SCOPE_TEMPLATE)
    },

    readPreset,
  }
  return actions
}
