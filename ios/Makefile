PYTHON ?= python3
BUILD_SCRIPT := scripts/build_ios.py
DEVICE_FLAG := $(if $(DEVICE),--device "$(DEVICE)",)
RELEASE_FLAG := $(if $(filter 1 true yes,$(RELEASE)),--release,)
TEAM_FLAG := $(if $(TEAM),--team "$(TEAM)",)
BUNDLE_FLAG := $(if $(BUNDLE_ID),--bundle-id "$(BUNDLE_ID)",)
FORCE_FLAG := $(if $(filter 1 true yes,$(FORCE)),--force,)
PAIR_FLAG := $(if $(filter 1 true yes,$(PAIR)),--pair,)
WORKSPACE_FLAG := $(if $(WORKSPACE),--workspace "$(WORKSPACE)",)
SIMULATOR ?= iPhone 17

.PHONY: help doctor init sim build install configure update test test-sim

help:
	@echo "WebLatexMCP iOS targets:"
	@echo "  make doctor       Check Xcode, signing, paired iPhones, and Tailscale"
	@echo "  make init         Generate gitignored Config/Local.xcconfig"
	@echo "  make sim          Build unsigned for iOS Simulator"
	@echo "  make build        Build for the selected paired iPhone"
	@echo "  make install      Build, install, and launch on the selected iPhone"
	@echo "  make configure    Relaunch with a pairing link (PAIR=1 WORKSPACE=...)"
	@echo "  make update       Build, install, and launch again"
	@echo "  make test         Run Python helper tests and lint Xcode project files"
	@echo "  make test-sim     Run the Swift tests on an iOS Simulator"
	@echo ""
	@echo "Optional: DEVICE=... RELEASE=1 TEAM=... BUNDLE_ID=... SIMULATOR=... FORCE=1 (init only)"
	@echo "Pairing: PAIR=1 WORKSPACE=/absolute/workspace (requires a running direct-MCP daemon)"
	@echo "Alternatively set WEB_LATEX_MCP_PAIRING_URL to hand off an existing link."

doctor:
	$(PYTHON) $(BUILD_SCRIPT) doctor

init:
	$(PYTHON) $(BUILD_SCRIPT) init-config $(TEAM_FLAG) $(BUNDLE_FLAG) $(FORCE_FLAG)

sim:
	$(PYTHON) $(BUILD_SCRIPT) build --simulator $(RELEASE_FLAG)

build:
	$(PYTHON) $(BUILD_SCRIPT) build $(DEVICE_FLAG) $(RELEASE_FLAG) $(TEAM_FLAG) $(BUNDLE_FLAG)

install:
	$(PYTHON) $(BUILD_SCRIPT) install $(DEVICE_FLAG) $(RELEASE_FLAG) $(TEAM_FLAG) $(BUNDLE_FLAG) $(PAIR_FLAG) $(WORKSPACE_FLAG)

configure:
	$(PYTHON) $(BUILD_SCRIPT) configure $(DEVICE_FLAG) $(BUNDLE_FLAG) $(PAIR_FLAG) $(WORKSPACE_FLAG)

update: install

test:
	$(PYTHON) $(BUILD_SCRIPT) test

test-sim:
	$(PYTHON) $(BUILD_SCRIPT) test-sim --simulator "$(SIMULATOR)"
