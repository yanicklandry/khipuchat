import { Router } from 'express'
import type { Request, Response } from 'express'
import expressBasicAuth from 'express-basic-auth'
import { handleListChats, handleSearchMessages, handleListMessages } from '../mcp'
import { isIndexed, semanticSearchMessages } from '../vec-db'
import { embedOne } from '../embeddings'
import { handleGetPresence, isPresenceError } from '../presence/query'

const router = Router()

// Guards every request, including the HTML page and unknown paths. Do not narrow
// this by path: route matching ignores case, so a prefix check can be bypassed.
router.use((req, res, next) => {
  const webUser = process.env['WEB_USER']
  const webPass = process.env['WEB_PASS']
  if (!webUser || !webPass) { next(); return }
  expressBasicAuth({ users: { [webUser]: webPass }, challenge: true })(req, res, next)
})

router.get('/api/chats', (req: Request, res: Response) => {
  try {
    const accountParam = req.query['account']
    const account = typeof accountParam === 'string' ? accountParam : undefined
    res.json(handleListChats({ account }))
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

router.get('/api/search', (req: Request, res: Response) => {
  try {
    const q = req.query['q']
    if (typeof q !== 'string' || q.trim() === '') {
      res.json([])
      return
    }
    const accountParam = req.query['account']
    const account = typeof accountParam === 'string' ? accountParam : undefined
    res.json(handleSearchMessages(q, { account }))
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

router.get('/api/messages/:chatId', (req: Request, res: Response) => {
  try {
    const chatId = parseInt(String(req.params['chatId'] ?? ''), 10)
    if (isNaN(chatId)) {
      res.status(400).json({ error: 'invalid chatId' })
      return
    }

    // Parse optional `before` param (positive integer unix timestamp)
    let before: number | undefined
    const beforeRaw = req.query['before']
    if (beforeRaw !== undefined) {
      const beforeVal = Number(beforeRaw)
      if (!Number.isInteger(beforeVal) || beforeVal <= 0) {
        res.status(400).json({ error: 'invalid before parameter' })
        return
      }
      before = beforeVal
    }

    // Parse optional `before_id` param (positive integer message id, only with `before`)
    let beforeId: number | undefined
    const beforeIdRaw = req.query['before_id']
    if (beforeIdRaw !== undefined) {
      const beforeIdVal = Number(beforeIdRaw)
      if (before === undefined || !Number.isInteger(beforeIdVal) || beforeIdVal <= 0) {
        res.status(400).json({ error: 'invalid before_id parameter' })
        return
      }
      beforeId = beforeIdVal
    }

    // Parse optional `limit` param (1–100, default 50)
    let limit = 50
    const limitRaw = req.query['limit']
    if (limitRaw !== undefined) {
      const limitVal = Number(limitRaw)
      if (!Number.isInteger(limitVal) || limitVal < 1 || limitVal > 100) {
        res.status(400).json({ error: 'invalid limit parameter' })
        return
      }
      limit = limitVal
    }

    const result = handleListMessages(chatId, { before, beforeId, limit })
    res.json(result)
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

router.get('/api/semantic-search', async (req: Request, res: Response) => {
  try {
    const q = req.query['q']

    // No query or empty query → return empty array
    if (typeof q !== 'string' || q.trim() === '') {
      res.json([])
      return
    }

    // Parse optional `limit` param (1–100, default 20)
    let limit = 20
    const limitRaw = req.query['limit']
    if (limitRaw !== undefined) {
      const limitVal = Number(limitRaw)
      if (!Number.isInteger(limitVal) || limitVal < 1 || limitVal > 100) {
        res.status(400).json({ error: 'invalid limit parameter' })
        return
      }
      limit = limitVal
    }

    // Check index exists before embedding
    if (!isIndexed('messages')) {
      res.json({ error: 'Embedding index not built. Run: npm run index:embeddings', results: [] })
      return
    }

    const vector = await embedOne(q)
    const raw = semanticSearchMessages(vector, { limit })

    // semanticSearchMessages returns SemanticMessageResult[] directly (no error shape)
    if (!Array.isArray(raw)) {
      const errMsg = (raw as { error: string }).error ?? 'semantic search failed'
      res.status(500).json({ error: errMsg })
      return
    }

    const results = raw.map(r => ({
      chat_id: r.chat_id,
      chat_name: r.chat_name,
      sender_name: r.sender_name ?? '',
      text: r.text ?? '',
      timestamp: r.timestamp,
      platform: r.platform,
    }))

    res.json(results)
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

router.get('/api/presence', (req: Request, res: Response) => {
  try {
    const raw = req.query['precision']
    if (raw !== undefined && raw !== 'coarse' && raw !== 'precise') {
      res.status(400).json({ error: 'invalid_precision' })
      return
    }
    // Coordinates only to an authenticated client (8.3): any page in the browser can reach an open loopback port.
    if (raw === 'precise' && !(process.env['WEB_USER'] && process.env['WEB_PASS'])) {
      res.status(403).json({ error: 'precise_requires_auth' })
      return
    }
    const result = handleGetPresence({ surface: 'operator', precision: raw })
    if (isPresenceError(result)) {
      res.status(500).json(result)
      return
    }
    res.json(result)
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

export default router
