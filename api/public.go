// Package api holds the HTTP contracts as files.
package api

import _ "embed"

// PublicYAML is the contract of the public API, as served at
// /api/public/v1/openapi.yaml.
//
//go:embed public.yaml
var PublicYAML []byte
