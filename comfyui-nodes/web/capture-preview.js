import { app } from '../../scripts/app.js'
import { api } from '../../scripts/api.js'
import { showSourcePreviewSize, watchSourcePreviewSizes } from './preview-size.js'

const bridge = '/ps-bridge/v1'
const nodeKinds = {
  PSBridgeLoadImage: 'image',
  PSBridgeLoadMask: 'mask'
}
const captureLabel = '捕获并预览'
const pasteLabel = '粘贴剪贴板'
const loadImageNodeKind = 'PSBridgeLoadImage'
let captureInFlight = null

async function bridgeRequest(path, options) {
  const response = await api.fetchApi(bridge + path, options)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data.error || `Photoshop 桥接请求失败（HTTP ${response.status}）`)
  }
  return data
}

async function requestCapture() {
  const { request_id: id } = await bridgeRequest('/capture-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  })
  const deadline = Date.now() + 137000
  while (Date.now() < deadline) {
    const startedAt = Date.now()
    const state = await bridgeRequest('/capture-requests/' + encodeURIComponent(id) + '?wait=15')
    if (state.error) throw new Error(state.error)
    if (state.capture_id) return state.capture_id
    if (Date.now() - startedAt < 250) {
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
  throw new Error('等待 Photoshop 捕获超时，请确认桥接面板可见。')
}

function hideCaptureIdWidget(node) {
  const widget = node.widgets?.find(item => item.name === 'capture_id')
  if (!widget) return null
  widget.type = 'hidden'
  widget.hidden = true
  widget.computeSize = () => [0, -4]
  widget.draw = () => {}
  return widget
}

function setNodeCaptureId(node, captureId) {
  const widget = node.widgets?.find(item => item.name === 'capture_id')
  if (widget) widget.value = captureId || ''
}

function displayPreview(node, image) {
  const key = node.graph === app.rootGraph ? String(node.id) : `${node.graph.id}:${node.id}`
  if (image) {
    // Setting the native output also feeds the Vue node renderer.
    app.nodeOutputs[key] = { images: [image] }
  } else {
    delete app.nodeOutputs[key]
    node.imgs = undefined
    node.images = undefined
    const previewWidget = node.widgets?.find(widget => widget.name === '$$canvas-image-preview')
    if (previewWidget) node.removeWidget(previewWidget)
  }
  node.setDirtyCanvas(true, true)
}

async function refreshPreview(origin, root, captureId) {
  if (!origin.graph || app.rootGraph !== root) return
  const kind = nodeKinds[origin.comfyClass]
  const query = new URLSearchParams({ capture_id: captureId, kind })
  try {
    const { image } = await bridgeRequest(`/capture-preview?${query}`)
    if (!origin.graph || app.rootGraph !== root) return
    setNodeCaptureId(origin, captureId)
    displayPreview(origin, image)
  } catch (error) {
    if (!origin.graph || app.rootGraph !== root) return
    displayPreview(origin, null)
    app.extensionManager.toast.warning('预览不可用', { description: error.message })
  }
}

async function captureAndPreview(node) {
  if (captureInFlight) return
  const root = app.rootGraph
  const toast = app.extensionManager.toast
  const progress = toast.loading('正在从 Photoshop 捕获…')
  captureInFlight = requestCapture()
  try {
    await refreshPreview(node, root, await captureInFlight)
  } catch (error) {
    toast.error('Photoshop 捕获失败', { description: error.message })
  } finally {
    toast.dismiss(progress)
    captureInFlight = null
  }
}

async function pasteClipboardImage(node) {
  const toast = app.extensionManager.toast
  try {
    if (!navigator.clipboard?.read) throw new Error('当前浏览器不支持读取剪贴板图片。')
    const items = await navigator.clipboard.read()
    let blob = null
    for (const item of items) {
      const imageType = item.types.find(type => type.startsWith('image/'))
      if (imageType) {
        blob = await item.getType(imageType)
        break
      }
    }
    if (!blob) throw new Error('剪贴板中没有图片。')
    const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
    const extension = extensions[blob.type] || 'png'
    const filename = `ps-bridge-clipboard-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`
    const form = new FormData()
    form.append('image', new File([blob], filename, { type: blob.type || 'image/png' }))
    form.append('type', 'input')
    form.append('subfolder', '')
    form.append('overwrite', 'true')
    const response = await api.fetchApi('/upload/image', { method: 'POST', body: form })
    const uploaded = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(uploaded.error || `图片上传失败（HTTP ${response.status}）`)
    const imageName = String(uploaded.name || filename)
    const imageWidget = node.widgets?.find(widget => widget.name === 'image')
    const sourceWidget = node.widgets?.find(widget => widget.name === 'source')
    if (!imageWidget) throw new Error('找不到图片选择控件，请重新载入工作流。')
    const values = imageWidget.options?.values
    if (Array.isArray(values) && !values.includes(imageName)) values.push(imageName)
    imageWidget.value = imageName
    if (sourceWidget) sourceWidget.value = '上传图片'
    node.setDirtyCanvas(true, true)
    toast.success('剪贴板图片已载入', { description: '运行工作流后会把结果居中导入 Photoshop。' })
  } catch (error) {
    toast.error('无法粘贴图片', { description: error.message })
  }
}

app.registerExtension({
  name: 'PhotoshopBridge.CapturePreview',
  setup() {
    watchSourcePreviewSizes()
  },
  nodeCreated(node) {
    if (!Object.hasOwn(nodeKinds, node.comfyClass)) return
    hideCaptureIdWidget(node)
    showSourcePreviewSize(node)
    const widget = node.addWidget('button', captureLabel, null, () => { void captureAndPreview(node) }, { serialize: false })
    widget.serialize = false
    if (node.comfyClass === loadImageNodeKind) {
      const pasteWidget = node.addWidget('button', pasteLabel, null, () => { void pasteClipboardImage(node) }, { serialize: false })
      pasteWidget.serialize = false
    }
  }
})
