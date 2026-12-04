import express from 'express';
const parser = express.json({ limit: '1500kb' });
/** Body-parser errors can include credential fragments; never forward them to Express logs. */
export function parsePlayJson(req, res, next) {
  parser(req, res, err => {
    if (err) return res.status(err.status === 413 ? 413 : 400).json({ ok: false, error: 'invalid-play-request-body' });
    next();
  });
}
