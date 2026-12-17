/*
 * 客户端半（里程碑 A 定义项：设置页一行「陪伴 Agent」，点开是完整配置面板）
 *
 * 装载格式与已安装的 dsh 客户端插件一致：
 *   window.__ModuleLoader__.load({ id, factory: (require) => module.exports })
 * 可用的 require 键：react、react/jsx-runtime（由宿主提供）。
 * 导出契约：{ apply, inject }；客户端 inject 是**服务名**（slots）。
 *
 * 面板不内嵌 iframe：按 /api/persona-agent/schema 动态渲染 9 个分组（与后台控制台同一份 schema），
 * 直接读写宿主同一套 /api/persona-agent 接口。记忆/备份/Person 这些非配置页给一个“新窗口打开”的入口。
 */
window.__ModuleLoader__.load({
  id: 'persona-agent',
  factory: (require) => {
    'use strict';
    var module = { exports: {} };
    var exports = module.exports;

    var jsx = require('react/jsx-runtime');
    var React = require('react');

    var API = '/api/persona-agent';
    var h = jsx.jsx;

    function api(path, opt) {
      var tok = (typeof window !== 'undefined' && window.__PERSONA_TOKEN__) || '';
      var o = Object.assign({ headers: { 'content-type': 'application/json' } }, opt || {});
      if (tok) o.headers = Object.assign({}, o.headers, { 'x-persona-token': tok });
      o.credentials = 'same-origin';
      return fetch(API + path, o).then(function (r) {
        return r.json().catch(function () {
          return {};
        }).then(function (j) {
          if (!r.ok) throw new Error(j.error || 'http_' + r.status);
          return j;
        });
      });
    }

    var S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '4px 2px', fontSize: '13px' },
      bar: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', opacity: 0.85, fontSize: '12px' },
      pill: { border: '1px solid var(--border, #333)', borderRadius: '999px', padding: '1px 8px' },
      group: { border: '1px solid var(--border, #333)', borderRadius: '8px', padding: '6px 10px' },
      summary: { cursor: 'pointer', fontWeight: 600, padding: '4px 0' },
      row: { display: 'grid', gridTemplateColumns: '210px 1fr', gap: '10px', alignItems: 'center', padding: '4px 0', borderBottom: '1px dashed rgba(128,128,128,.25)' },
      label: { fontSize: '12px', opacity: 0.8 },
      note: { display: 'block', fontSize: '11px', opacity: 0.6 },
      input: { width: '100%', padding: '5px 7px', borderRadius: '6px', border: '1px solid var(--border, #333)', background: 'transparent', color: 'inherit', font: 'inherit' },
      btns: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      btn: { padding: '5px 12px', borderRadius: '6px', border: '1px solid var(--border, #333)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      primary: { padding: '5px 12px', borderRadius: '6px', border: '1px solid #4c9aff', background: '#4c9aff', color: '#08121f', cursor: 'pointer', fontWeight: 600 },
      link: { marginLeft: 'auto', fontSize: '12px', opacity: 0.8 },
      ok: { color: '#51b87c' },
      bad: { color: '#e05a5a' },
      hint: { fontSize: '12px', opacity: 0.65 },
    };

    function fieldInput(f, value, onChange) {
      var t = f.type;
      if (t === 'boolean') {
        return h('input', { type: 'checkbox', checked: !!value, disabled: f.write === 'readonly', onChange: function (e) { onChange(e.target.checked); } });
      }
      if (t === 'select') {
        return h(
          'select',
          { style: S.input, value: value == null ? '' : String(value), disabled: f.write === 'readonly', onChange: function (e) { onChange(e.target.value); } },
          (f.options || []).map(function (o) {
            return h('option', { key: o.value, value: o.value }, o.label);
          }),
        );
      }
      if (t === 'number') {
        return h('input', {
          type: 'number',
          style: S.input,
          value: value == null ? '' : value,
          min: f.min,
          max: f.max,
          disabled: f.write === 'readonly',
          onChange: function (e) { onChange(e.target.value === '' ? '' : Number(e.target.value)); },
        });
      }
      if (t === 'json') {
        return h('textarea', {
          rows: 2,
          style: S.input,
          defaultValue: JSON.stringify(value == null ? {} : value),
          disabled: f.write === 'readonly',
          onChange: function (e) { onChange(e.target.value); },
        });
      }
      if (t === 'secret') {
        return h('input', {
          type: 'password',
          style: S.input,
          placeholder: value ? '已设置（' + value + '）' : '未设置',
          onChange: function (e) { onChange(e.target.value); },
        });
      }
      return h('input', {
        style: S.input,
        value: value == null ? '' : String(value),
        disabled: f.write === 'readonly',
        onChange: function (e) { onChange(e.target.value); },
      });
    }

    function PersonaAgentPanel() {
      var _schema = React.useState(null);
      var schema = _schema[0];
      var setSchema = _schema[1];
      var _settings = React.useState(null);
      var settings = _settings[0];
      var setSettings = _settings[1];
      var _draft = React.useState({});
      var draft = _draft[0];
      var setDraft = _draft[1];
      var _state = React.useState(null);
      var state = _state[0];
      var setState = _state[1];
      var _msg = React.useState('');
      var msg = _msg[0];
      var setMsg = _msg[1];
      var _err = React.useState('');
      var err = _err[0];
      var setErr = _err[1];

      function load() {
        return Promise.all([api('/schema'), api('/settings'), api('/state')])
          .then(function (r) {
            setSchema(r[0]);
            setSettings(r[1]);
            setState(r[2]);
            setErr('');
          })
          .catch(function (e) {
            setErr('读取配置失败：' + e.message + '（后台控制台是否在运行？）');
          });
      }

      React.useEffect(function () {
        load();
      }, []);

      if (err) {
        return h('div', { style: S.wrap }, h('div', { style: S.bad }, err), h('button', { style: S.btn, onClick: load }, '重试'));
      }
      if (!schema || !settings) return h('div', { style: S.hint }, '加载中…');

      var flat = {};
      settings.groups.forEach(function (g) {
        g.fields.forEach(function (f) {
          flat[f.key] = f;
        });
      });

      function setField(key, val) {
        setDraft(Object.assign({}, draft, (function () { var o = {}; o[key] = val; return o; })()));
      }

      function save() {
        var keys = Object.keys(draft);
        if (!keys.length) {
          setMsg('没有改动');
          return;
        }
        api('/settings', { method: 'PATCH', body: JSON.stringify({ patch: draft, revision: settings.revision }) })
          .then(function (r) {
            setDraft({});
            setMsg('已保存（revision ' + r.revision + '）');
            return load();
          })
          .catch(function (e) {
            setMsg('');
            setErr('保存失败：' + e.message);
          });
      }

      function probe() {
        setMsg('测试连接中…');
        api('/provider/probe', { method: 'POST', body: '{}' })
          .then(function (r) {
            setMsg((r.ok ? '连接正常' : '连接不通') + '：' + r.detail);
          })
          .catch(function (e) {
            setMsg('测试失败：' + e.message);
          });
      }

      var v = function (k) {
        return k in draft ? draft[k] : flat[k] ? flat[k].value : '';
      };

      var statusBar = h(
        'div',
        { style: S.bar },
        h('span', { style: S.pill }, '模型：' + (flat['provider.model'] ? flat['provider.model'].value : '未配置')),
        h('span', { style: S.pill }, '人格 Kernel v' + ((state && state.kernel && state.kernel.version) || 0)),
        h('span', { style: S.pill }, '情绪 P' + Number((state && state.emotion && state.emotion.fast && state.emotion.fast.p) || 0).toFixed(2)),
        h('span', { style: S.pill }, '疲劳：' + ((state && state.fatigue) || 'awake')),
        h('a', { style: S.link, href: '/persona-agent', target: '_blank', rel: 'noreferrer' }, '打开完整控制台（记忆 / 会话备份 / Person）↗'),
      );

      var groups = settings.groups.map(function (g) {
        return h(
          'details',
          { key: g.key, style: S.group },
          h('summary', { style: S.summary }, g.title + '（' + g.fields.length + '）'),
          g.fields.map(function (f) {
            return h(
              'div',
              { key: f.key, style: S.row },
              h(
                'div',
                { style: S.label },
                f.label,
                f.write === 'readonly' ? '（只读）' : f.write === 'owner' ? '（仅本人可改）' : '',
                f.note ? h('span', { style: S.note }, f.note) : null,
              ),
              h('div', null, fieldInput(f, v(f.key), function (val) { setField(f.key, val); })),
            );
          }),
        );
      });

      return h(
        'div',
        { style: S.wrap },
        statusBar,
        h('div', { style: S.hint }, '这是后台配置面板；聊天发生在 平台3 / 平台4 / 平台1。所有修改即时生效（存储路径迁移除外）。API key 只回掩码。'),
        h(
          'div',
          { style: S.btns },
          h('button', { style: S.primary, onClick: save }, '保存'),
          h('button', { style: S.btn, onClick: probe }, '测试连接'),
          h('button', { style: S.btn, onClick: load }, '刷新'),
          msg ? h('span', { style: S.ok }, msg) : null,
        ),
        groups,
      );
    }

    var inject = ['slots'];

    function apply(ctx) {
      ctx.effect(function () {
        return ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'persona-agent',
              order: 70,
              label: function () {
                return '陪伴 Agent';
              },
            },
            function () {
              return h(PersonaAgentPanel, null);
            },
          );
        });
      }, 'persona-agent: settings section');
    }

    module.exports = { name: 'persona-agent', inject: inject, apply: apply, PersonaAgentPanel: PersonaAgentPanel };
    return module.exports;
  },
});
