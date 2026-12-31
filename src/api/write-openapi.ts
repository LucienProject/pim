// Écrit la description OpenAPI sur la sortie standard : `npm run openapi` en tire web/openapi.json et les types du front.
import { openApiDocument } from './openapi.ts'

process.stdout.write(JSON.stringify(openApiDocument(), null, 2) + '\n')
