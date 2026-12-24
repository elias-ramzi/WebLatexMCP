PYTHON ?= python3
BUILD_SCRIPT := scripts/build_ios.py

# Single-quote the raw value of variable $(1) for /bin/sh without Make expansion or comma splitting.
sq_var = '$(subst ','\'',$(value $(1)))'
# Emit $(2) only when the trimmed raw value of variable $(1) is 1, true, or yes (case-insensitive).
bool_flag = $(if $(strip $(value $(1))),$(if $(filter true,$(shell case '$(subst ','\'',$(strip $(value $(1))))' in (1|[tT][rR][uU][eE]|[yY][eE][sS]) printf true ;; esac)),$(2),),)

DEVICE_FLAG := $(if $(value DEVICE),--device $(call sq_var,DEVICE),)
RELEASE_FLAG := $(call bool_flag,RELEASE,--release)
TEAM_FLAG := $(if $(value TEAM),--team $(call sq_var,TEAM),)
BUNDLE_FLAG := $(if $(value BUNDLE_ID),--bundle-id $(call sq_var,BUNDLE_ID),)
FORCE_FLAG := $(call bool_flag,FORCE,--force)
PAIR_FLAG := $(call bool_flag,PAIR,--pair)
NO_LAUNCH_FLAG := $(call bool_flag,NO_LAUNCH,--no-launch)
WORKSPACE_FLAG := $(if $(filter undefined,$(origin WORKSPACE)),,--workspace $(call sq_var,WORKSPACE))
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
	@echo "Optional: DEVICE=... RELEASE=1 TEAM=... BUNDLE_ID=... SIMULATOR=... FORCE=1 (init only) NO_LAUNCH=1 (install only)"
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
	$(PYTHON) $(BUILD_SCRIPT) install $(DEVICE_FLAG) $(RELEASE_FLAG) $(TEAM_FLAG) $(BUNDLE_FLAG) $(PAIR_FLAG) $(WORKSPACE_FLAG) $(NO_LAUNCH_FLAG)

configure:
	$(PYTHON) $(BUILD_SCRIPT) configure $(DEVICE_FLAG) $(BUNDLE_FLAG) $(PAIR_FLAG) $(WORKSPACE_FLAG)

update: install

test:
	$(PYTHON) $(BUILD_SCRIPT) test

test-sim:
	$(PYTHON) $(BUILD_SCRIPT) test-sim --simulator $(call sq_var,SIMULATOR)
