# Zmeet — build & deploy
#
# Backend  -> Go binary on the Oracle server (systemd service `zmeet`), behind nginx at api.zmeet.online
# Frontend -> static Astro build on Cloudflare Pages (project `zmeet`), served at zmeet.online
#
# Override any var inline, e.g.:  make deploy-backend SSH_HOST=1.2.3.4

# ── config (override with env or `make VAR=...`) ──
SSH_KEY       ?= $(HOME)/Downloads/SSH Key Apr 19 2025.key
SSH_USER      ?= ubuntu
SSH_HOST      ?= 140.238.167.90
REMOTE_DIR    ?= /opt/zmeet
SERVICE       ?= zmeet
API_BASE      ?= https://api.zmeet.online
WEB_URL       ?= https://zmeet.online
PAGES_PROJECT ?= zmeet
BIN           := /tmp/zmeet-server-arm64

SSH := ssh -i "$(SSH_KEY)" -o ConnectTimeout=20 $(SSH_USER)@$(SSH_HOST)
SCP := scp -i "$(SSH_KEY)" -o ConnectTimeout=20

.DEFAULT_GOAL := help
.PHONY: help deploy deploy-backend deploy-frontend build-backend build-frontend \
        restart-backend logs-backend health ssh

help: ## Show this help
	@echo "Zmeet deploy targets:"
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
	  awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-18s\033[0m %s\n",$$1,$$2}'

deploy: deploy-backend deploy-frontend ## Deploy backend + frontend

# ── backend (Oracle) ──
build-backend: ## Cross-compile the backend for the Oracle ARM server
	cd backend && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
	  go build -ldflags="-s -w" -o $(BIN) ./cmd/server
	@echo "built $(BIN)"

deploy-backend: build-backend ## Build, upload binary, and restart the backend service
	# Copy to a temp name, then atomically replace — can't overwrite a running binary directly (ETXTBSY).
	$(SCP) $(BIN) "$(SSH_USER)@$(SSH_HOST):$(REMOTE_DIR)/zmeet-server.new"
	$(SSH) 'chmod +x $(REMOTE_DIR)/zmeet-server.new && mv -f $(REMOTE_DIR)/zmeet-server.new $(REMOTE_DIR)/zmeet-server && sudo systemctl restart $(SERVICE) && sleep 1 && systemctl is-active $(SERVICE)'
	@echo "✓ backend deployed & restarted"
	@curl -fsS $(API_BASE)/healthz && echo

restart-backend: ## Restart the backend service (no rebuild)
	$(SSH) 'sudo systemctl restart $(SERVICE) && sleep 1 && systemctl is-active $(SERVICE)'

logs-backend: ## Tail backend logs
	$(SSH) 'sudo journalctl -u $(SERVICE) -f -o cat'

ssh: ## Open an SSH session to the server
	$(SSH)

# ── frontend (Cloudflare Pages) ──
build-frontend: ## Build the static site with the production API base
	PUBLIC_API_BASE=$(API_BASE) npm run build

deploy-frontend: build-frontend ## Build and deploy the frontend to Cloudflare Pages
	npx --yes wrangler@latest pages deploy ./dist --project-name $(PAGES_PROJECT) --branch main --commit-dirty=true
	@echo "✓ frontend deployed to Pages project '$(PAGES_PROJECT)'"

# ── checks ──
health: ## Hit the production health + auth endpoints
	@echo "api  /healthz     :" $$(curl -fsS $(API_BASE)/healthz)
	@echo "api  /api/auth/me :" $$(curl -fsS $(API_BASE)/api/auth/me)
	@echo "web  /            :" $$(curl -fsS -o /dev/null -w '%{http_code}' $(WEB_URL)/)
