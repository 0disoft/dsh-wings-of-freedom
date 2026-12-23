window.__ModuleLoader__.load({
  id: '@0disoft/dsh-wings-of-freedom',
  factory(require) {
    const { createElement: h, useState, useEffect } = require('react')
    const api = '/plugins/wings-of-freedom/api'
    const strings = {
      ko: [
        '새로고침',
        '범위 검사',
        '다른 플러그인이 전송 함수를 변경했습니다',
        '아직 관측한 요청이 없습니다',
        '세션',
        '상태',
        '입력 / 캐시 / 출력',
        '추정 USD',
        '다음 요청',
        '원본 유지',
        '간결하게',
        '검토',
        '불러오기 또는 저장 실패',
        '소스 코드',
        '응답 거절',
      ],
      en: [
        'Refresh',
        'Scope gate',
        'Another plugin changed fetch',
        'No observed requests yet',
        'Session',
        'Status',
        'Input / cached / output',
        'Est. USD',
        'Next request',
        'Observe',
        'Concise',
        'Review',
        'Could not load or save',
        'Source code',
        'Refusal',
      ],
      zh: [
        '刷新',
        '范围检查',
        '其他插件已更改 fetch',
        '暂无请求',
        '会话',
        '状态',
        '输入 / 缓存 / 输出',
        '预估美元',
        '下次请求',
        '原样',
        '简洁',
        '审查',
        '读取或保存失败',
        '源代码',
        '拒绝',
      ],
    }
    function Panel() {
      const [lang, language] = useState(
        navigator.language.slice(0, 2) in strings
          ? navigator.language.slice(0, 2)
          : 'en',
      )
      const [data, update] = useState(null),
        [err, error] = useState(false),
        [busy, pending] = useState(false)
      const t = strings[lang]
      async function load(body) {
        pending(true)
        try {
          const r = await fetch(
            api,
            body
              ? {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    'x-wings-action': 'set',
                  },
                  body: JSON.stringify(body),
                }
              : {},
          )
          if (!r.ok) throw Error()
          update(await r.json())
          error(false)
        } catch {
          error(true)
        } finally {
          pending(false)
        }
      }
      useEffect(() => {
        load()
      }, [])
      const cell = {
        padding: '10px 12px',
        whiteSpace: 'nowrap',
        textAlign: 'left',
        borderBottom: '1px solid #8884',
      }
      const select = (value, items, action, label) =>
        h(
          'select',
          {
            value,
            disabled: busy,
            'aria-label': label,
            onChange: (e) => action(e.target.value),
          },
          items.map(([v, l]) => h('option', { key: v, value: v }, l)),
        )
      return h(
        'section',
        { style: { padding: 20, overflow: 'auto', height: '100%' } },
        h('h2', null, 'Wings of Freedom'),
        select(
          lang,
          [
            ['ko', '한국어'],
            ['en', 'English'],
            ['zh', '中文'],
          ],
          language,
          'Language',
        ),
        ' ',
        h('button', { disabled: busy, onClick: () => load() }, t[0]),
        ' ',
        h(
          'a',
          {
            href: 'https://github.com/0disoft/dsh-wings-of-freedom/tree/v0.1.0',
            target: '_blank',
            rel: 'noreferrer',
          },
          t[13] + ' · AGPL-3.0',
        ),
        err && h('p', { role: 'alert' }, t[12]),
        data &&
          h(
            'p',
            null,
            t[1],
            data.gate ? ' ✓' : ' ✗',
            data.conflict ? ' · ⚠ ' + t[2] : '',
          ),
        data && !data.events.length && h('p', null, t[3]),
        data?.events.length > 0 &&
          h(
            'table',
            { style: { borderCollapse: 'collapse' } },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                t.slice(4, 9).map((x) => h('th', { style: cell, key: x }, x)),
              ),
            ),
            h(
              'tbody',
              null,
              data.events.map((e, i) => {
                const u = e.usage
                return h(
                  'tr',
                  { key: i },
                  [
                    (e.commandCode ? 'Command Code' : e.protocol) +
                      ' · ' +
                      (e.session ?? '—'),
                    (e.status || '…') +
                      (e.stream ? ' SSE' : '') +
                      (e.refused ? ' · ' + t[14] : ''),
                    u ? [u.input, u.cached, u.output].join(' / ') : '—',
                    u?.cost?.toFixed(6) ?? '—',
                    e.session
                      ? select(
                          data.sessions[e.session] ?? data.fallback,
                          data.presets.map((p, j) => [p, t[9 + j]]),
                          (preset) => load({ session: e.session, preset }),
                          t[8] + ' ' + e.session,
                        )
                      : '—',
                  ].map((x, j) => h('td', { style: cell, key: j }, x)),
                )
              }),
            ),
          ),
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
          [
            'sidebar.panellist',
            { id, order: 22, label },
            () => h('span', null, '◈'),
          ],
          ['main', { key: id }, () => h(Panel)],
        ])
          ctx.effect(() =>
            slots.inject(name, () => slots.register({ name, ...desc }, render)),
          )
      },
    }
  },
})
