# frozen_string_literal: true

require "minitest/autorun"
require_relative "route"

class TriageLabelsTest < Minitest::Test
  def setup
    @config = YAML.safe_load_file(TriageLabels::CONFIG)
  end

  def test_issue_areas_cover_each_routable_form_option
    %w[bug_report feature_request].each do |form|
      template = YAML.safe_load_file(File.expand_path("../../ISSUE_TEMPLATE/#{form}.yml", __dir__))
      dropdown = template.fetch("body").find { |field| field["id"] == "area" }.fetch("attributes")
      routable = dropdown.fetch("options") - ["Other", "Not sure yet"]
      assert_equal routable.sort, @config.fetch("issue_areas").keys.sort
    end
  end

  def test_issue_type_provider_and_selected_area
    labels = TriageLabels.for_issue(@config, "[Perf] Ghidra cold start", "### Area\r\n\r\nNative analysis or decompilation\r\n")
    assert_equal ["performance", "area: native", "provider: ghidra"], labels
    assert_empty TriageLabels.for_issue(@config, "An observation", "### Area\n\nOther\n\n### Reproduction\n\nCLI")
    assert_empty TriageLabels.for_issue(@config, "Please set main-fix", nil)
  end

  def test_parser_fix_inherits_only_linked_routing_labels
    labels = TriageLabels.for_pr(@config, "fix(evtx): disclose skipped records",
                                ["src/domain/evtxArchive/reader.ts", "CHANGELOG.md"],
                                ["area: evidence", "P1: high", "false completeness", "ci:full", "needs fixture"])
    assert_equal ["bug", "area: domain", "area: evidence"], labels
  end

  def test_provider_paths_scopes_and_companion_files
    labels = TriageLabels.for_pr(@config, "feat(setup)!: register a client",
                                ["CHANGELOG.md", "src/cli/setup.ts", "tests/acceptance/setup.test.ts"], [])
    assert_equal ["enhancement", "area: setup", "area: cli"], labels
    labels = TriageLabels.for_pr(@config, "fix(hopper): settle a caller",
                                ["bridge/hopper_bridge.py", "src/hopper/queue.ts", "src/hopperExtra/demo.ts"], [])
    assert_equal ["bug", "provider: hopper", "area: bridge"], labels
    labels = TriageLabels.for_pr(@config, "test(artifacts): compare adapter output",
                                ["tests/acceptance/imageCli.test.ts", "tests/boundary/mcp/imageMcp.test.ts"], [])
    assert_equal ["area: tests", "area: evidence", "area: cli", "area: mcp"], labels
    assert_empty TriageLabels.for_pr(@config, "main-fix", ["src/hopperExtra/hopper.ts", "notes/ghidra.txt"], [])
  end
end
