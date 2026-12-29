/**
 * 链接与工具输出契约测试：node --test test/test-link.mjs
 *
 * 独立临时 HOME、关闭无头浏览器体检；mock ctx 的 getOrigin 返回可变 origin，
 * 验证 show_page 返回完整 url、text 行序（最后一行仍供前端 pageRefOf 解析）、
 * output.schema / render / presentationMeta、description 引导与真实 HTTP 可访问性。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsp-link-test-'))
process.env.HOME = process.env.USERPROFILE = tmp
process.env.DSH_PAGES_CHECK = '0'

const { apply, ROUTE, TOOL } = await import(new URL('../lib/index.js', import.meta.url))

const DEFAULT_ORIGIN = 'http://127.0.0.1:3080'
const HTML_BODY = '<!doctype html><html><body><h1>hi</h1></body></html>'

const routes = new Map()
const tools = new Map()
const disposers = []
let mockOrigin = DEFAULT_ORIGIN
let getOriginImpl = () => mockOrigin

apply({
    effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
        register: (r) => { routes.set(r.path, r.handler); return () => {} },
        getOrigin: () => getOriginImpl(),
    },
    tools: { register: (t) => { tools.set(t.name, t); return () => {} } },
    get: () => undefined,
})

const server = http.createServer((req, res) => {
    const fn = routes.get(new URL(req.url, 'http://x').pathname)
    if (fn) return fn(req, res)
    res.writeHead(404)
    res.end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

test.after(() => {
    server.close()
    server.closeAllConnections?.()
    for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* 清理兜底 */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true })
})

const tool = tools.get(TOOL)

function withOrigin(origin, fn) {
    const prevOrigin = mockOrigin
    const prevImpl = getOriginImpl
    mockOrigin = origin
    getOriginImpl = () => mockOrigin
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            mockOrigin = prevOrigin
            getOriginImpl = prevImpl
        })
}

function assertMatchesSchema(value, schema) {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), '返回值必须是对象')
    assert.ok(schema && typeof schema === 'object', 'output.schema 必须存在')
    for (const key of schema.required || []) {
        assert.ok(Object.hasOwn(value, key), `缺少 required 字段: ${key}`)
    }
    if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
            assert.ok(Object.hasOwn(schema.properties || {}, key), `schema 之外多出字段（additionalProperties: false）: ${key}`)
        }
    }
    for (const [key, prop] of Object.entries(schema.properties || {})) {
        if (!Object.hasOwn(value, key)) continue
        if (prop.type === 'string') assert.equal(typeof value[key], 'string', `${key} 应为 string`)
        else if (prop.type === 'number') assert.equal(typeof value[key], 'number', `${key} 应为 number`)
        else if (prop.type === 'object') assert.ok(value[key] && typeof value[key] === 'object', `${key} 应为 object`)
    }
}

function assertTextContract(out, expectedOrigin) {
    assert.equal(typeof out.text, 'string')
    const lines = out.text.split('\n')
    assert.ok(lines.every((line) => line.length > 0), 'text 经 filter(Boolean) 后不应有空行')
    assert.match(lines[0], /页面已生成/, '第 1 行应说明页面已生成')
    assert.ok(lines[0].includes('右侧栏'), '第 1 行应说明会在右侧栏弹出预览')
    assert.ok(lines[0].includes('紧凑卡片'), '第 1 行应说明对话里显示紧凑卡片')
    assert.ok(!lines[0].includes('页面直接嵌在对话里'), '第 1 行不应再说「页面直接嵌在对话里」')
    assert.equal(lines[1], 'page_id: ' + out.id + '（要改这一页就带上它再调 show_page，会存成新版本）', '第 2 行 page_id 说明须保持不变')
    const tail = lines[lines.length - 1]
    const penultimate = lines[lines.length - 2]
    assert.match(tail, /^\/dsh-pages\/page\?id=[a-z0-9]{6,16}-[a-f0-9]{8}&v=\d+(&h=\d+)?$/, '最后一行必须符合 pageRefOf 解析格式')
    assert.ok(tail.startsWith(ROUTE + '?id=' + out.id + '&v=' + out.v), '最后一行 id/v 必须与返回值一致')
    assert.equal(
        penultimate,
        '完整网页链接（请务必在你的最终回复正文中用 Markdown 链接格式附上此完整 URL，例如 [页面标题](' + out.url + ')）：' + out.url,
        '倒数第二行必须是固定格式的完整链接与 Markdown 贴链接指令',
    )
    assert.ok(penultimate.includes(out.url), '倒数第二行必须包含完整 out.url')
    assert.match(penultimate, /Markdown/, '倒数第二行必须包含 Markdown 格式指令')
    if (expectedOrigin !== undefined) {
        assert.equal(out.url, expectedOrigin + ROUTE + '?id=' + encodeURIComponent(out.id) + '&v=' + out.v, 'url 必须由 origin + ROUTE + id/v 拼成')
    }
}

test('工具注册、output.schema 与 presentationMeta 契约', () => {
    assert.ok(tool, 'tools.get(\'show_page\') 必须存在')
    assert.equal(tool.name, 'show_page')
    assert.equal(TOOL, 'show_page')
    assert.ok(tool.output && typeof tool.output === 'object', 'tool.output 必须存在')
    const schema = tool.output.schema
    assert.ok(schema, 'output.schema 必须存在')
    assert.equal(schema.additionalProperties, false, 'additionalProperties 必须保持 false')
    assert.ok(schema.properties && schema.properties.url, 'schema.properties 必须包含 url')
    assert.equal(schema.properties.url.type, 'string', 'schema.properties.url.type 必须为 string')
    assert.deepEqual(schema.required, ['text', 'id', 'url'], 'required 必须为 [\'text\', \'id\', \'url\']')
    assert.equal(schema.properties.text.type, 'string')
    assert.equal(schema.properties.id.type, 'string')
    assert.equal(schema.properties.v.type, 'number')
    assert.equal(schema.properties.title.type, 'string')
    assert.equal(schema.properties.display.type, 'string')
    assert.equal(schema.properties.template.type, 'string')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.output.presentationMeta, 'function', '必须新增 output.presentationMeta 函数')
    assert.deepEqual(tool.parameters.properties.display.enum, ['inline', 'card'], 'display 枚举保持不变')
    assert.match(tool.parameters.properties.display.description, /右侧栏|侧边栏/)
    assert.match(tool.parameters.properties.display.description, /紧凑卡片/)
})

test('description 引导模型最终回复附完整 URL，并说明右侧栏弹出与紧凑卡片', () => {
    const desc = tool.description
    assert.match(desc, /完整.*URL|完整.*链接/, 'description 须要求附完整 URL / 完整链接')
    assert.match(desc, /Markdown/, 'description 须要求 Markdown 链接格式')
    assert.match(desc, /最终回复/, 'description 须明确在最终回复中附链接')
    assert.ok(desc.includes('右侧栏'), 'description 须包含右侧栏自动弹出说明')
    assert.ok(desc.includes('紧凑卡片'), 'description 须包含紧凑卡片说明')
    assert.ok(!desc.includes('调用后回复里不要再贴 HTML / data，一两句话说明页面里有什么就行'), '不得保留旧的错误引导句')
    assert.ok(desc.includes('改已经做好的页面'), '改页面的说明须保留')
    assert.ok(
        desc.startsWith('把回答做成一页网页，生成后会自动在右侧栏弹出整页预览（能点能用、可导出），对话里显示紧凑卡片，同时你可以把完整网页链接发给用户在浏览器打开。'),
        'description 开头须按契约替换',
    )
})

test('html 生成页面：url、text 行序、render、presentationMeta 与 schema 校验', async () => {
    await withOrigin(DEFAULT_ORIGIN, async () => {
        const out = await tool.execute({ title: '测试对比页', html: HTML_BODY })
        assert.match(out.id, /^[a-z0-9]{6,16}-[a-f0-9]{8}$/)
        assert.equal(out.v, 1)
        assert.equal(out.title, '测试对比页')
        assert.equal(typeof out.url, 'string')
        assert.ok(out.url.startsWith('http://'), 'url 必须以 http:// 开头')
        assert.ok(!out.url.includes('&h='), 'url 不得带 &h=')
        assert.ok(!out.url.includes('&theme='), 'url 不得带 &theme=')
        assert.equal(out.url, mockOrigin + '/dsh-pages/page?id=' + out.id + '&v=1', 'url 须取自 webServer.getOrigin()')
        assertTextContract(out, mockOrigin)
        assert.deepEqual(tool.output.render({}, out), [{ type: 'text', text: out.text }], 'render 须返回 value.text')
        const rendered = tool.output.render({}, out)
        assert.ok(rendered[0].text.includes(out.url), 'render 产出的模型可见文本必须包含完整 url')
        assert.deepEqual(
            tool.output.presentationMeta({}, out),
            { id: out.id, v: 1, title: '测试对比页', display: out.display, url: out.url },
            'presentationMeta 字段须与契约完全一致',
        )
        assertMatchesSchema(out, tool.output.schema)
    })
})

test('compare 模板生成页面：template 字段保留且符合 schema', async () => {
    await withOrigin(DEFAULT_ORIGIN, async () => {
        const out = await tool.execute({
            title: '测试对比页',
            template: 'compare',
            data: { items: [{ name: 'A' }, { name: 'B' }] },
        })
        assert.equal(out.v, 1)
        assert.equal(out.template, 'compare', '套模板时返回值须保留 template 字段')
        assert.equal(out.url, mockOrigin + ROUTE + '?id=' + encodeURIComponent(out.id) + '&v=1')
        assertTextContract(out, mockOrigin)
        assert.ok(out.text.split('\n')[0].includes('对比'), '第 1 行须包含模板名')
        assert.deepEqual(
            tool.output.presentationMeta({}, out),
            { id: out.id, v: 1, title: '测试对比页', display: out.display, url: out.url },
        )
        assertMatchesSchema(out, tool.output.schema)
    })
})

test('带 page_id 更新已有页面：v=2、url 与 text 最后一行同步更新', async () => {
    await withOrigin(DEFAULT_ORIGIN, async () => {
        const first = await tool.execute({ title: '版本演进', html: HTML_BODY })
        const out = await tool.execute({ title: '版本演进', html: '<!doctype html><html><body><h1>v2</h1></body></html>', page_id: first.id })
        assert.equal(out.id, first.id)
        assert.equal(out.v, 2)
        assert.ok(out.url.endsWith('&v=2'), 'v=2 时 url 必须以 &v=2 结尾')
        assert.equal(out.url, mockOrigin + ROUTE + '?id=' + out.id + '&v=2')
        assertTextContract(out, mockOrigin)
        assert.match(out.text.split('\n').at(-1), /&v=2(&h=\d+)?$/, 'text 最后一行须含 &v=2')
        assert.equal(tool.output.presentationMeta({}, out).v, 2, 'presentationMeta.v 须为 2')
        assertMatchesSchema(out, tool.output.schema)
    })
})

test('origin 兜底：getOrigin 尾斜杠去除、空值与抛错时回退默认 origin', async () => {
    await withOrigin('http://localhost:9999/', async () => {
        const out = await tool.execute({ title: '尾斜杠测试', html: HTML_BODY })
        assert.ok(out.url.startsWith('http://localhost:9999/dsh-pages/page?id='), 'getOrigin 尾斜杠须去掉，不能出现双斜杠')
        assert.ok(!out.url.includes('9999//'), 'origin 后不得出现 //')
        assert.equal(out.url, 'http://localhost:9999' + ROUTE + '?id=' + out.id + '&v=1')
        assertTextContract(out, 'http://localhost:9999')
    })
    await withOrigin('', async () => {
        const out = await tool.execute({ title: '空 origin 兜底', html: HTML_BODY })
        assert.equal(out.url, DEFAULT_ORIGIN + ROUTE + '?id=' + out.id + '&v=1', 'getOrigin 为空时须兜底 http://127.0.0.1:3080')
        assertTextContract(out, DEFAULT_ORIGIN)
    })
    const prevImpl = getOriginImpl
    getOriginImpl = () => { throw new Error('mock getOrigin failed') }
    try {
        const out = await tool.execute({ title: '异常 origin 兜底', html: HTML_BODY })
        assert.equal(out.url, DEFAULT_ORIGIN + ROUTE + '?id=' + out.id + '&v=1', 'getOrigin 抛错时须兜底 http://127.0.0.1:3080')
        assertTextContract(out, DEFAULT_ORIGIN)
    } finally {
        getOriginImpl = prevImpl
    }
})

test('真实 HTTP 可访问性：通过 url 与最后一行路径均能取回 200 HTML', async () => {
    await withOrigin('http://127.0.0.1:' + port, async () => {
        const out = await tool.execute({ title: 'HTTP 可访问测试', html: HTML_BODY })
        assert.equal(out.url, 'http://127.0.0.1:' + port + ROUTE + '?id=' + out.id + '&v=1')
        const fetchText = (target) => new Promise((resolve, reject) => {
            const req = http.get(target, { headers: { host: '127.0.0.1:' + port } }, (res) => {
                const chunks = []
                res.on('data', (c) => chunks.push(c))
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
            })
            req.on('error', reject)
        })
        const byUrl = await fetchText(out.url)
        assert.equal(byUrl.status, 200, '通过 out.url 请求须返回 200')
        assert.match(byUrl.headers['content-type'], /text\/html/)
        assert.match(byUrl.body, /<h1>hi<\/h1>/)
        const tailPath = out.text.split('\n').at(-1)
        const byPath = await fetchText('http://127.0.0.1:' + port + tailPath)
        assert.equal(byPath.status, 200, '通过 text 最后一行路径请求须返回 200')
        assert.match(byPath.body, /<h1>hi<\/h1>/)
    })
})
