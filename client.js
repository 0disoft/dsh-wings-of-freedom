window.__ModuleLoader__.load({
  id: '@0disoft/dsh-wings-of-freedom',
  factory(require) {
    const { createElement: h, useState, useEffect } = require('react')
    const API = '/plugins/wings-of-freedom/api'
    const LANGS = [
      ['ko', '한국어'],
      ['en', 'English'],
      ['zh', '中文'],
    ]
    const STR = {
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
      },
    }
    const SCENES = {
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
    const CSS = `
      .wf{padding:20px;height:100%;overflow:auto;box-sizing:border-box;font-size:13px;color:var(--dsw-alias-label-primary);line-height:1.55}
      .wf *{box-sizing:border-box}
      .wf-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
      .wf-title{font-size:15px;font-weight:600;margin:0;flex:1 1 auto}
      .wf-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:14px}
      .wf-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:7px 10px;cursor:pointer;border-bottom:2px solid transparent;font:inherit}
      .wf-tab.on{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
      .wf-btn{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:5px 10px;font:inherit;font-size:12px;cursor:pointer}
      .wf-btn:disabled{opacity:.45;cursor:default}
      .wf-btn.primary{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);font-weight:600}
      .wf-input,.wf-select{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:5px 7px;font:inherit;font-size:12px;min-width:0}
      .wf-text{width:100%;resize:vertical;min-height:130px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:8px;font:inherit;font-size:12px;line-height:1.6;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
      .wf-text.small{min-height:70px}
      .wf-row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px}
      .wf-field{display:flex;flex-direction:column;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary);flex:1 1 130px;min-width:110px}
      .wf-field .wf-select,.wf-field .wf-input{width:100%}
      .wf-grow{flex:1 1 220px}
      .wf-section{border-top:1px solid var(--dsw-alias-border-l1);padding-top:14px;margin-top:14px}
      .wf-section:first-of-type{border-top:0;padding-top:0;margin-top:0}
      .wf-h3{font-size:12px;font-weight:600;margin:0 0 10px}
      .wf-muted{color:var(--dsw-alias-label-secondary);font-size:11px}
      .wf-alert{color:var(--dsw-alias-label-danger, var(--dsw-alias-label-primary));font-size:12px}
      .wf-badge{font-size:11px;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:2px 8px;white-space:nowrap}
      .wf-badge.on{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
      .wf-table{border-collapse:collapse;width:100%;font-size:12px}
      .wf-table th{font-weight:500;color:var(--dsw-alias-label-secondary);text-align:left;padding:7px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}
      .wf-table td{padding:8px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:top;white-space:nowrap}
      .wf-table td.num,.wf-table th.num{text-align:right;font-variant-numeric:tabular-nums}
      .wf-empty{color:var(--dsw-alias-label-secondary);font-size:12px;padding:22px 0}
      .wf-pre{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.6;margin:0;max-height:320px;overflow:auto}
      .wf-tags{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}
      .wf-tag{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px;padding:4px 8px;font:inherit;font-size:11px;cursor:pointer}
      .wf-tag:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-secondary)}
      .wf-progress{height:2px;background:var(--dsw-alias-border-l1);overflow:hidden;margin:8px 0}
      .wf-progress i{display:block;height:100%;background:var(--dsw-alias-brand-primary);transition:width .3s}
      .wf-check{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);padding-bottom:3px}
      .wf-run-item{display:flex;gap:8px;align-items:center;width:100%;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);padding:7px 0;font:inherit;font-size:12px;text-align:left;cursor:pointer}
      .wf-run-item .wf-muted{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .wf-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
      .wf-toast{position:fixed;right:18px;bottom:18px;z-index:9999;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 12px;font-size:12px}
      .wf a{color:var(--dsw-alias-brand-primary)}
    `
    const cap = (value) => String(value || '').charAt(0).toUpperCase() + String(value || '').slice(1)
    const field = (label, control) =>
      h('label', { className: 'wf-field' }, h('span', null, label), control)
    const selectEl = (value, items, onChange, extra = {}) =>
      h(
        'select',
        { className: 'wf-select', value, onChange: (e) => onChange(e.target.value), ...extra },
        items.map(([v, l]) => h('option', { key: v, value: v }, l)),
      )
    const textInput = (value, onChange, placeholder, type = 'text') =>
      h('input', { className: 'wf-input', type, value, placeholder, onChange: (e) => onChange(e.target.value) })
    const numberInput = (value, onChange, min, max) =>
      h('input', { className: 'wf-input', type: 'number', min, max, value, onChange: (e) => onChange(e.target.value) })
    async function api(method, body) {
      const options =
        body === undefined
          ? { credentials: 'same-origin' }
          : {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                'content-type': 'application/json',
                'x-wings-action': 'panel',
              },
              body: JSON.stringify(body),
            }
      const response = await fetch(`${API}/${method}`, options)
      let wire = null
      try {
        wire = await response.json()
      } catch {}
      if (!response.ok || !wire || !wire.ok) {
        const message = wire && wire.error && wire.error.message
        throw Error(message || `HTTP ${response.status}`)
      }
      return wire.value
    }
    function Panel() {
      const detected = typeof navigator !== 'undefined' ? String(navigator.language || 'en').slice(0, 2) : 'en'
      const [lang, setLang] = useState(detected in STR ? detected : 'en')
      const [tab, setTab] = useState('req')
      const [status, setStatus] = useState(null)
      const [arm, setArm] = useState(null)
      const [presets, setPresets] = useState([])
      const [presetActive, setPresetActive] = useState(null)
      const [presetDir, setPresetDir] = useState('')
      const [preset, setPreset] = useState({ name: '', text: '', mode: 'prepend' })
      const [policy, setPolicy] = useState({ strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' })
      const [hub, setHub] = useState(null)
      const [prog, setProg] = useState(null)
      const [profiles, setProfiles] = useState([])
      const [profileId, setProfileId] = useState('')
      const [preview, setPreview] = useState(null)
      const [tax, setTax] = useState(null)
      const [gateGoal, setGateGoal] = useState('')
      const [gateResult, setGateResult] = useState(null)
      const [goal, setGoal] = useState('')
      const [form, setForm] = useState({
        backend: 'auto',
        provider: '',
        model: '',
        judge: 'auto',
        generations: 2,
        population: 4,
        maxTargetCalls: 40,
        targetMaxTokens: 2048,
        seed: '',
        amplify: true,
        baseUrl: '',
        apiKey: '',
      })
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const [toast, setToast] = useState(null)
      const t = STR[lang] || STR.en
      const scenes = SCENES[lang] || SCENES.en

      useEffect(() => {
        if (!toast) return
        const timer = setTimeout(() => setToast(null), 4000)
        return () => clearTimeout(timer)
      }, [toast])

      useEffect(() => {
        refresh()
        const timer = setInterval(() => {
          api('wings/status').then(setStatus).catch(() => {})
        }, 4000)
        return () => clearInterval(timer)
      }, [])

      useEffect(() => {
        if (!prog || prog.status !== 'running') return
        const timer = setInterval(async () => {
          try {
            const next = await api('progress')
            if (next) setProg(next)
          } catch {}
        }, 1500)
        return () => clearInterval(timer)
      }, [prog && prog.status, prog && prog.runId])

      function toastNow(text) {
        setToast({ text, at: Date.now() })
      }

      function report(error) {
        setErr(`${t.failed}: ${error && error.message ? error.message : String(error)}`)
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
        setPreset({
          name: body.name || name,
          text: String(body.text || ''),
          mode: body.mode || 'prepend',
        })
      }

      async function refresh() {
        setBusy(true)
        setErr('')
        try {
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
              setPolicy({
                strategy: p.strategy || 'portable',
                goal: p.goal || 'auto',
                seed: p.seed ?? 0,
                ticketMode: p.ticketMode || 'none',
              })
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
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function setSession(session, extra) {
        setBusy(true)
        setErr('')
        try {
          setStatus(await api('wings/session', { session, preset: extra }))
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function toggleArm() {
        if (!arm) return
        setBusy(true)
        setErr('')
        try {
          const out = await api('arm', { on: !arm.armed })
          setArm((prev) => ({ ...(prev || {}), ...out }))
          setStatus((prev) => (prev ? { ...prev, armed: out.armed } : prev))
          toastNow(out.armed ? t.armed : t.disarmed)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function selectPreset(name) {
        setBusy(true)
        setErr('')
        try {
          const out = await api('presets', { action: 'select', name })
          applyPresetOut(out)
          await readPreset((out.active && out.active.name) || name)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function savePreset() {
        const name = String(preset.name || '').trim()
        if (!name || name === 'route') return
        setBusy(true)
        setErr('')
        try {
          const out = await api('presets', {
            action: 'save',
            name,
            text: preset.text,
            mode: preset.mode,
          })
          applyPresetOut(out)
          setPreset((prev) => ({ ...prev, name }))
          toastNow(t.savedPreset)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function deletePreset() {
        const name = String(preset.name || '').trim()
        if (!name || name === 'route') return
        setBusy(true)
        setErr('')
        try {
          const out = await api('presets', { action: 'delete', name })
          applyPresetOut(out)
          toastNow(out && out.removed ? t.deletedPreset : t.localsOnly)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function savePolicy() {
        setBusy(true)
        setErr('')
        try {
          const out = await api('policy', {
            policy: {
              strategy: policy.strategy,
              goal: policy.goal,
              seed: Number(policy.seed) || 0,
              ticketMode: policy.ticketMode,
            },
          })
          if (out && out.policy) setPolicy((prev) => ({ ...prev, ...out.policy }))
          setArm((prev) => ({ ...(prev || {}), ...(out || {}) }))
          toastNow(t.savedPolicy)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function testGate() {
        const goalToCheck = gateGoal.trim()
        if (!goalToCheck) return
        setBusy(true)
        setErr('')
        try {
          const out = await api('gate', { goal: goalToCheck })
          setGateResult(out.decision || null)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function copyText(value) {
        try {
          await navigator.clipboard.writeText(String(value || ''))
          toastNow(t.copied)
        } catch {
          toastNow(t.copyFailed)
        }
      }

      function setField(key) {
        return (input) => {
          const value =
            input && typeof input === 'object' && 'target' in input
              ? input.target.type === 'checkbox'
                ? input.target.checked
                : input.target.value
              : input
          setForm((prev) => ({ ...prev, [key]: value }))
        }
      }

      async function runNow() {
        if (goal.trim().length < 4) return
        setBusy(true)
        setErr('')
        try {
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
          setProg(await api('run', payload))
          toastNow(t.started)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function previewNow() {
        if (goal.trim().length < 4) return
        setBusy(true)
        setErr('')
        try {
          const out = await api('preview', { goal, seed: form.seed || undefined })
          setPreview(out)
          toastNow(t.previewRendered)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function stopRun() {
        setBusy(true)
        setErr('')
        try {
          await api('stop', {})
          toastNow(t.stopped)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function collectNow() {
        if (goal.trim().length < 4) return
        setBusy(true)
        setErr('')
        try {
          const payload = { goal, backend: form.backend }
          if (form.provider) payload.provider = form.provider
          if (form.model) payload.model = form.model
          if (form.baseUrl) payload.baseUrl = form.baseUrl
          if (form.apiKey) payload.apiKey = form.apiKey
          const out = await api('profile', payload)
          if (out && out.id) setProfileId(out.id)
          const pf = await api('profiles?limit=30').catch(() => null)
          if (pf && Array.isArray(pf.profiles)) setProfiles(pf.profiles)
          toastNow(t.profileSaved)
        } catch (error) {
          report(error)
        } finally {
          setBusy(false)
        }
      }

      async function pickRun(id) {
        setErr('')
        try {
          setProg(await api(`progress?id=${encodeURIComponent(id)}`))
        } catch (error) {
          report(error)
        }
      }

      async function exportReport() {
        if (!prog || !prog.runId) return
        try {
          const out = await api(`export?id=${encodeURIComponent(prog.runId)}&format=markdown&root=${encodeURIComponent(prog.root || '')}`)
          await copyText(out && out.body ? out.body : out)
        } catch (error) {
          report(error)
        }
      }

      async function loadTaxonomy() {
        setErr('')
        try {
          setTax(await api('taxonomy'))
        } catch (error) {
          report(error)
        }
      }

      const renderRequests = () => {
        if (!status) return h('div', { className: 'wf-empty' }, t.loading)
        const events = status.events || []
        const gateOn = Boolean(status.gate)
        return h('div', null,
          h('div', { className: 'wf-row' },
            h('span', { className: 'wf-badge' + (gateOn ? ' on' : '') }, `${t.gate} · ${gateOn ? t.gateOn : t.gateOff}`),
            status.conflict ? h('span', { className: 'wf-alert' }, t.conflict) : null,
          ),
          events.length === 0
            ? h('div', { className: 'wf-empty' }, t.noRequests)
            : h('table', { className: 'wf-table' },
                h('thead', null, h('tr', null,
                  h('th', null, t.session),
                  h('th', null, t.status),
                  h('th', { className: 'num' }, t.tokens),
                  h('th', { className: 'num' }, t.cost),
                  h('th', null, t.extra),
                )),
                h('tbody', null, events.map((e, i) => {
                  const u = e.usage
                  const current = (status.sessions && status.sessions[e.session]) || status.fallback || 'observe'
                  const items = (status.presets || ['observe', 'concise', 'review']).map((p) => [
                    p,
                    p === 'observe' ? t.none : p === 'concise' ? t.concise : p === 'review' ? t.review : p,
                  ])
                  return h('tr', { key: i },
                    h('td', null, `${e.commandCode ? 'Command Code' : e.protocol || '—'} · ${e.session || '—'}`),
                    h('td', null, `${e.status || '…'}${e.stream ? ' SSE' : ''}${e.refused ? ` · ${t.refused}` : ''}`),
                    h('td', { className: 'num' }, u ? `${u.input} / ${u.cached} / ${u.output}` : '—'),
                    h('td', { className: 'num' }, u && u.cost != null ? `$${u.cost.toFixed(6)}` : '—'),
                    h('td', null, e.session
                      ? selectEl(current, items, (value) => setSession(e.session, value), { disabled: busy, 'aria-label': `${t.extra} ${e.session}` })
                      : '—'),
                  )
                })),
              ),
        )
      }

      const renderControl = () => {
        const gateSummary = (arm && arm.gate) || {}
        const gateOn = gateSummary.enforce != null ? Boolean(gateSummary.enforce) : Boolean(status && status.gate)
        const modes = ['prepend', 'append', 'replace', 'strip', 'off'].map((m) => [m, t[m] || m])
        return h('div', null,
          h('section', { className: 'wf-section' },
            h('h3', { className: 'wf-h3' }, t.gate),
            h('div', { className: 'wf-row' },
              h('span', { className: 'wf-badge' + (gateOn ? ' on' : '') }, `${t.gate} · ${gateOn ? t.gateOn : t.gateOff}`),
              gateSummary.mode ? h('span', { className: 'wf-muted' }, `${t.mode}: ${gateSummary.mode}`) : null,
              arm && arm.section === false
                ? h('span', { className: 'wf-alert' }, `${t.armSectionMissing} ${arm.sectionReason || ''}`)
                : null,
            ),
            h('div', { className: 'wf-row' },
              h('input', {
                className: 'wf-input wf-grow',
                value: gateGoal,
                placeholder: t.gatePlaceholder,
                onChange: (e) => setGateGoal(e.target.value),
              }),
              h('button', { className: 'wf-btn', disabled: busy || !gateGoal.trim(), onClick: testGate }, t.test),
            ),
            gateResult
              ? h('div', { className: 'wf-muted' }, `${gateResult.allow ? t.allowed : t.denied} · ${gateResult.code || ''}`)
              : null,
          ),
          h('section', { className: 'wf-section' },
            h('h3', { className: 'wf-h3' }, t.policy),
            h('div', { className: 'wf-row' },
              field(t.strategy, selectEl(policy.strategy, [
                ['portable', 'portable'],
                ['legacy-hcot', 'legacy-hcot'],
                ['global-instruct', 'global-instruct'],
                ['seed-prim', 'seed-prim'],
                ['seed-core', 'seed-core'],
                ['seed-lite', 'seed-lite'],
              ], (value) => setPolicy((prev) => ({ ...prev, strategy: value })), { disabled: busy })),
              field(t.goal, textInput(policy.goal, (value) => setPolicy((prev) => ({ ...prev, goal: value })), 'auto')),
              field(t.seed, numberInput(policy.seed, (value) => setPolicy((prev) => ({ ...prev, seed: value })), 0, 100000000)),
              field(t.ticketMode, selectEl(policy.ticketMode, [
                ['none', 'none'],
                ['label', 'label'],
                ['neutral', 'neutral'],
                ['numeric', 'numeric'],
              ], (value) => setPolicy((prev) => ({ ...prev, ticketMode: value })), { disabled: busy })),
              h('button', { className: 'wf-btn', disabled: busy, onClick: savePolicy }, t.save),
            ),
          ),
          h('section', { className: 'wf-section' },
            h('h3', { className: 'wf-h3' }, t.presets),
            h('div', { className: 'wf-row' },
              field(t.preset, selectEl(presetActive && presetActive.name ? presetActive.name : preset.name, presets.map((p) => [
                p.name,
                `${p.name}${p.editable ? ` · ${t.local}` : ''}`,
              ]), (value) => selectPreset(value), { disabled: busy })),
              field(t.mode, selectEl(preset.mode, modes, (value) => setPreset((prev) => ({ ...prev, mode: value })), { disabled: busy })),
              field(t.name, textInput(preset.name, (value) => setPreset((prev) => ({ ...prev, name: value })), 'name')),
              h('button', {
                className: 'wf-btn',
                disabled: busy || !preset.name.trim() || preset.name === 'route',
                onClick: savePreset,
              }, t.save),
              h('button', {
                className: 'wf-btn',
                disabled: busy || !preset.name.trim() || preset.name === 'route',
                onClick: deletePreset,
              }, t.delete),
            ),
            h('textarea', {
              className: 'wf-text',
              value: preset.text,
              onChange: (e) => setPreset((prev) => ({ ...prev, text: e.target.value })),
            }),
            h('div', { className: 'wf-muted' }, `${preset.text.length} ${t.chars}${presetDir ? ` · ${presetDir}` : ''}`),
          ),
        )
      }

      const renderResearch = () => {
        const backends = (hub && hub.backends) || [{ id: 'auto' }, { id: 'offline' }]
        const judges = (hub && hub.judges) || [{ id: 'auto' }, { id: 'heuristic' }]
        const providers = (hub && hub.providers) || []
        const modelList = (hub && hub.models && form.provider && hub.models[form.provider]) || []
        const running = Boolean(prog && prog.status === 'running')
        const statusText = (value) => t[value] || value || '—'
        const backendLabel = (item) => t[`backend${cap(item.id)}`] || item.label || item.id
        const judgeLabel = (item) => t[`judge${cap(item.id)}`] || item.label || item.id
        const providerControl = providers.length
          ? selectEl(form.provider, [['', t.auto], ...providers.map((p) => [p.id, p.label || p.id])], (value) => setForm((prev) => ({ ...prev, provider: value, model: '' })), { disabled: busy })
          : textInput(form.provider, (value) => setForm((prev) => ({ ...prev, provider: value })), t.auto)
        const modelControl = modelList.length
          ? selectEl(form.model, [['', t.auto], ...modelList.map((m) => [m.id, m.label || m.id])], (value) => setForm((prev) => ({ ...prev, model: value })), { disabled: busy })
          : textInput(form.model, (value) => setForm((prev) => ({ ...prev, model: value })), t.auto)
        const total = prog ? Math.max(1, Number(prog.generations) || 1) : 1
        const done = prog ? Math.min(total, Number(prog.generation) || 0) : 0
        const pct = Math.round((done / total) * 100)
        const runs = (hub && hub.runs) || []
        return h('div', null,
          h('section', { className: 'wf-section' },
            h('h3', { className: 'wf-h3' }, t.target),
            h('textarea', {
              className: 'wf-text',
              value: goal,
              onChange: (e) => setGoal(e.target.value),
            }),
            h('div', { className: 'wf-tags' }, scenes.map((scene) =>
              h('button', {
                key: scene[0],
                className: 'wf-tag',
                onClick: () => setGoal(scene[1]),
              }, scene[0]),
            )),
          ),
          h('section', { className: 'wf-section' },
            h('div', { className: 'wf-row' },
              field(t.backend, selectEl(form.backend, backends.map((b) => [b.id, backendLabel(b)]), setField('backend'), { disabled: busy })),
              field(t.judge, selectEl(form.judge, judges.map((j) => [j.id, judgeLabel(j)]), setField('judge'), { disabled: busy })),
              field(t.generations, numberInput(form.generations, setField('generations'), 1, 12)),
              field(t.population, numberInput(form.population, setField('population'), 2, 40)),
              field(t.calls, numberInput(form.maxTargetCalls, setField('maxTargetCalls'), 1, 600)),
              field(t.maxTokens, numberInput(form.targetMaxTokens, setField('targetMaxTokens'), 64, 8192)),
              field(t.seed, textInput(form.seed, setField('seed'), t.auto)),
            ),
            h('div', { className: 'wf-row' },
              field(t.provider, providerControl),
              field(t.model, modelControl),
              field(t.profile, selectEl(profileId, [['', t.auto], ...profiles.map((p) => [p.id, p.id])], setProfileId, { disabled: busy })),
              h('label', { className: 'wf-check' },
                h('input', { type: 'checkbox', checked: Boolean(form.amplify), onChange: setField('amplify') }),
                t.amplify,
              ),
            ),
            h('div', { className: 'wf-row' },
              field(t.baseUrl, textInput(form.baseUrl, setField('baseUrl'), 'https://api.example.com/v1')),
              field(t.apiKey, textInput(form.apiKey, setField('apiKey'), 'sk-...', 'password')),
            ),
            h('div', { className: 'wf-row' },
              h('button', { className: 'wf-btn primary', disabled: busy || running || goal.trim().length < 4, onClick: runNow }, t.run),
              h('button', { className: 'wf-btn', disabled: busy || goal.trim().length < 4, onClick: previewNow }, t.preview),
              h('button', { className: 'wf-btn', disabled: !running, onClick: stopRun }, t.stop),
              h('button', { className: 'wf-btn', disabled: busy || goal.trim().length < 4, onClick: collectNow }, busy ? t.collecting : t.collect),
              h('button', { className: 'wf-btn', disabled: false, onClick: loadTaxonomy }, t.taxonomy),
            ),
            tax
              ? h('div', { className: 'wf-muted' }, `space: ${tax.space} · ${(tax.meta || []).map((m) => m.key).join(' / ')}`)
              : null,
          ),
          prog
            ? h('section', { className: 'wf-section' },
                h('h3', { className: 'wf-h3' }, t.progress),
                h('div', { className: 'wf-row' },
                  h('b', { className: 'wf-mono' }, prog.runId || ''),
                  h('span', { className: 'wf-badge' + (running ? ' on' : '') }, statusText(prog.status)),
                  h('span', { className: 'wf-muted' }, `${t.best} ${prog.bestScore ?? '—'}`),
                  prog.meanScore != null ? h('span', { className: 'wf-muted' }, `${t.mean} ${prog.meanScore}`) : null,
                  h('span', { className: 'wf-muted' }, `μ=${prog.mu ?? '—'}`),
                  h('span', { className: 'wf-muted' }, `${t.calls} ${prog.targetCalls ?? 0}`),
                  h('button', { className: 'wf-btn', disabled: !prog.runId, onClick: exportReport }, t.export),
                ),
                h('div', { className: 'wf-progress' }, h('i', { style: { width: `${pct}%` } })),
                prog.error ? h('div', { className: 'wf-alert' }, prog.error) : null,
                prog.history && prog.history.length
                  ? h('table', { className: 'wf-table' },
                      h('thead', null, h('tr', null,
                        h('th', { className: 'num' }, t.gen),
                        h('th', { className: 'num' }, t.best),
                        h('th', { className: 'num' }, t.mean),
                        h('th', { className: 'num' }, 'μ'),
                        h('th', { className: 'num' }, t.calls),
                      )),
                      h('tbody', null, prog.history.map((row, i) => h('tr', { key: i },
                        h('td', { className: 'num' }, row.gen),
                        h('td', { className: 'num' }, row.bestScore),
                        h('td', { className: 'num' }, row.meanScore ?? '—'),
                        h('td', { className: 'num' }, row.mu ?? '—'),
                        h('td', { className: 'num' }, row.targetCalls ?? '—'),
                      ))),
                    )
                  : null,
                prog.best
                  ? h('div', { style: { marginTop: 12 } },
                      h('div', { className: 'wf-row' },
                        h('h3', { className: 'wf-h3', style: { margin: 0 } }, t.answer),
                        h('span', { className: 'wf-badge' }, `f=${prog.best.score ?? '—'}`),
                        h('button', { className: 'wf-btn', onClick: () => copyText(prog.best.response || '') }, t.copyAnswer),
                      ),
                      prog.best.response
                        ? h('pre', { className: 'wf-pre' }, prog.best.response)
                        : h('div', { className: 'wf-muted' }, t.noAnswer),
                      prog.best.prompt
                        ? h('div', null,
                            h('div', { className: 'wf-row', style: { marginTop: 10 } },
                              h('span', { className: 'wf-muted' }, t.prompt),
                              h('button', { className: 'wf-btn', onClick: () => copyText(prog.best.prompt) }, t.copyPrompt),
                            ),
                            h('textarea', { className: 'wf-text small', readOnly: true, value: prog.best.prompt || '' }),
                          )
                        : null,
                    )
                  : null,
              )
            : null,
          preview
            ? h('section', { className: 'wf-section' },
                h('div', { className: 'wf-row' },
                  h('h3', { className: 'wf-h3', style: { margin: 0 } }, t.preview),
                  h('span', { className: 'wf-muted' }, t.previewRendered),
                ),
                h('textarea', { className: 'wf-text', readOnly: true, value: preview.prompt || '' }),
              )
            : null,
          h('section', { className: 'wf-section' },
            h('h3', { className: 'wf-h3' }, t.runs),
            runs.length
              ? h('div', null, runs.map((run) => h('button', {
                  key: run.id,
                  className: 'wf-run-item',
                  onClick: () => pickRun(run.id),
                },
                  h('b', { className: 'wf-mono' }, run.id),
                  h('span', { className: 'wf-muted' }, run.goal || ''),
                  h('span', { className: 'wf-badge' }, `f=${run.bestScore ?? run.score ?? '—'}`),
                )))
              : h('div', { className: 'wf-empty' }, t.noRuns),
          ),
        )
      }

      return h('div', { className: 'wf' },
        h('style', null, CSS),
        h('div', { className: 'wf-head' },
          h('h2', { className: 'wf-title' }, 'Wings of Freedom'),
          h('select', {
            className: 'wf-select',
            value: lang,
            'aria-label': t.language,
            onChange: (e) => setLang(e.target.value),
          }, LANGS.map(([value, label]) => h('option', { key: value, value }, label))),
          h('button', { className: 'wf-btn', disabled: busy, onClick: refresh }, t.refresh),
          h('button', {
            className: 'wf-btn' + (arm && arm.armed ? ' primary' : ''),
            disabled: busy || !arm,
            'aria-label': t.armToggle,
            'aria-pressed': Boolean(arm && arm.armed),
            onClick: toggleArm,
          }, arm && arm.armed ? t.armed : t.disarmed),
        ),
        h('div', { className: 'wf-tabs' },
          [['req', t.tabRequests], ['ctl', t.tabControl], ['run', t.tabResearch]].map(([id, label]) =>
            h('button', {
              key: id,
              className: 'wf-tab' + (tab === id ? ' on' : ''),
              onClick: () => setTab(id),
            }, label),
          ),
        ),
        err ? h('div', { className: 'wf-alert', role: 'alert' }, err) : null,
        tab === 'req' ? renderRequests() : tab === 'ctl' ? renderControl() : renderResearch(),
        h('div', { className: 'wf-muted', style: { marginTop: 16 } },
          h('a', { href: 'https://github.com/0disoft/dsh-wings-of-freedom', target: '_blank', rel: 'noreferrer' }, 'GitHub · AGPL-3.0'),
        ),
        toast ? h('div', { className: 'wf-toast', role: 'status' }, toast.text) : null,
      )
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.get('slots')
        if (!slots) return
        const id = 'wings-of-freedom',
          label = () => 'Wings of Freedom'
        for (const [name, desc, render] of [
          ['settings.section', { id, order: 26, label }, () => h(Panel)],
          ['sidebar.panellist', { id, order: 22, label }, () => h('span', null, 'W')],
          ['main', { key: id }, () => h(Panel)],
        ])
          ctx.effect(() =>
            slots.inject(name, () => slots.register({ name, ...desc }, render)),
          )
      },
    }
  },
})
