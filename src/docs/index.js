// src/docs/index.js — Swagger UI and the OpenAPI document.
//
//   GET /api/docs                → Swagger UI (try requests with "Authorize")
//   GET /api/docs/openapi.json   → the OpenAPI 3.0 document (Postman can import it)
//
// API_DOCS_ENABLED=true|false switches them on or off. When it is unset they
// are on everywhere except NODE_ENV=production, so the live API does not
// publish its admin endpoints unless someone chooses to.

import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './openapi.js';

export function apiDocsEnabled(env = process.env) {
  if (env.API_DOCS_ENABLED === 'true') return true;
  if (env.API_DOCS_ENABLED === 'false') return false;
  return env.NODE_ENV !== 'production';
}

const router = Router();

router.get('/openapi.json', (req, res) => res.json(openApiSpec));

router.use(
  '/',
  swaggerUi.serve,
  swaggerUi.setup(openApiSpec, {
    customSiteTitle: 'HunterX API',
    swaggerOptions: { persistAuthorization: true, displayRequestDuration: true, docExpansion: 'none', tagsSorter: 'alpha' },
  }),
);

export default router;
