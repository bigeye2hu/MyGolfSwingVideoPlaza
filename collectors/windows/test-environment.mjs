import {fileURLToPath} from 'node:url'

// Test runner workers and their CLI children use reserved origins and synthetic IDs.
process.env.HUIBEI_PRODUCTION_ORIGIN='https://www.workbench.example.invalid'
process.env.HUIBEI_PRODUCTION_ORG='fixture-org'
process.env.HUIBEI_COLLECTOR_USERNAME='fixture-collector'
process.env.HUIBEI_STAGING_ORIGIN='https://staging.example.invalid'
process.env.HUIBEI_LEGACY_SOURCES_FILE=fileURLToPath(new URL('./fixtures/legacy-sources.json',import.meta.url))
