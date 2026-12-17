# frozen_string_literal: true

require "minitest/autorun"
require_relative "route"

class TriageLabelsTest < Minitest::Test
  def setup
    @config = YAML.safe_load_file(TriageLabels::CONFIG)
  end

  def test_retries_a_connection_failure_and_discards_incomplete_output
    calls = []
    waits = []
    failed = Struct.new(:success?, :exitstatus).new(false, 1)
    passed = Struct.new(:success?, :exitstatus).new(true, 0)
    replies = [
      ["incomplete page\n", "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n", failed],
      ["current page\n", "", passed]
    ]
    capture = ->(*args) { calls << args; replies.shift }
    stdout, stderr = capture_io do
      result = TriageLabels.api("repos/example/rea/pulls", "--method", "GET", "--paginate",
                                retry_connection: true, capture: capture, wait: waits.method(:<<))
      assert_equal "current page\n", result
    end
    assert_empty stdout
    assert_includes stderr, "error connecting to api.github.com"
    assert_includes stderr, "Retrying GitHub API read"
    assert_equal [["gh", "api", "repos/example/rea/pulls", "--method", "GET", "--paginate"]] * 2, calls
    assert_equal [1], waits
    assert_empty replies
  end

  def test_retry_is_bounded_and_label_writes_are_not_replayed
    error_message = "error connecting to api.github.com\n"
    failed = Struct.new(:success?, :exitstatus).new(false, 1)
    [true, false].each do |read|
      calls = []
      waits = []
      args = read ? ["repos/example/rea/pulls", "--method", "GET"] :
                    ["repos/example/rea/issues/12/labels", "--method", "POST", "-f", "labels[]=bug"]
      capture = ->(*command) { calls << command; ["", error_message, failed] }
      _, stderr = capture_io do
        error = assert_raises(RuntimeError) do
          TriageLabels.api(*args, retry_connection: read, capture: capture, wait: waits.method(:<<))
        end
        assert_equal "GitHub API request failed (exit 1)", error.message
      end
      attempts = read ? 2 : 1
      assert_equal [["gh", "api", *args]] * attempts, calls
      assert_equal(read ? [1] : [], waits)
      assert_equal attempts, stderr.lines.count { |line| line == error_message }
    end
  end

  def test_http_failures_stop_without_a_connection_retry
    failed = Struct.new(:success?, :exitstatus).new(false, 1)
    ["gh: Resource not accessible by integration (HTTP 403)", "gh: API rate limit exceeded (HTTP 429)"].each do |message|
      calls = 0
      capture = ->(*) { calls += 1; ["", "#{message}\n", failed] }
      _, stderr = capture_io do
        assert_raises(RuntimeError) do
          TriageLabels.api("repos/example/rea/pulls", "--method", "GET", retry_connection: true,
                            capture: capture, wait: ->(*) { flunk("HTTP errors must not trigger a connection retry") })
        end
      end
      assert_equal "#{message}\n", stderr
      assert_equal 1, calls
    end
  end

  def test_apply_retries_default_reads_without_replaying_label_posts
    original_capture3 = Open3.method(:capture3)
    original_sleep = Kernel.method(:sleep)
    calls = []
    waits = []
    failed = Struct.new(:success?, :exitstatus).new(false, 1)
    passed = Struct.new(:success?, :exitstatus).new(true, 0)
    connection_error = "error connecting to api.github.com\n"
    issue = JSON.generate(state: "open", title: "[Bug] parser fails", body: nil, labels: [])
    Open3.define_singleton_method(:capture3) do |*args|
      calls << args
      calls.length == 2 ? [issue, "", passed] : ["", connection_error, failed]
    end
    Kernel.define_singleton_method(:sleep) { |seconds| waits << seconds }

    stdout, stderr = capture_io do
      error = assert_raises(RuntimeError) do
        TriageLabels.apply(repo: "example/rea", number: 12, is_pr: false)
      end
      assert_equal "GitHub API request failed (exit 1)", error.message
    end

    assert_equal [
      ["gh", "api", "repos/example/rea/issues/12"],
      ["gh", "api", "repos/example/rea/issues/12"],
      ["gh", "api", "repos/example/rea/issues/12/labels", "--method", "POST", "-f", "labels[]=bug"]
    ], calls
    assert_equal [1], waits
    assert_equal 1, stderr.lines.count { |line| line.include?("Retrying GitHub API read") }
    assert_empty stdout
  ensure
    Open3.define_singleton_method(:capture3, original_capture3)
    Kernel.define_singleton_method(:sleep, original_sleep)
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

  def test_closed_and_already_labeled_issues_do_not_write
    ["closed", "open"].each do |state|
      request = lambda do |*args|
        assert_equal ["repos/example/rea/issues/12"], args
        JSON.generate(state: state, title: "[Bug] parser fails", body: nil, labels: [{name: "bug"}])
      end
      TriageLabels.apply(repo: "example/rea", number: 12, is_pr: false, request: request)
    end
  end

  def test_closed_pull_requests_stop_after_the_initial_query
    ["CLOSED", "MERGED"].each do |state|
      request = lambda do |*args|
        assert_equal "graphql", args.first
        JSON.generate(state: state)
      end
      TriageLabels.apply(repo: "example/rea", number: 12, is_pr: true, request: request)
    end
  end

  def test_pr_routes_complete_paths_without_a_second_read
    calls = []
    request = lambda do |*args|
      calls << args
      next "[]" if args.include?("POST")

      assert_equal "graphql", args.first
      JSON.generate(state: "OPEN", title: "fix: explain a parser error", label_count: 1,
                    labels: ["bug"], linked_issues: [], changed_files: 1,
                    files: {totalCount: 1, pageInfo: {hasNextPage: false}, nodes: [{path: "src/hopper/parser.ts"}]})
    end
    capture_io { TriageLabels.apply(repo: "example/rea", number: 12, is_pr: true, request: request) }
    assert_equal 2, calls.length
    assert_equal ["repos/example/rea/issues/12/labels", "--method", "POST", "-f", "labels[]=provider: hopper"], calls.last
  end

  def test_pr_recovers_unavailable_or_incomplete_paths
    page = {totalCount: 1, pageInfo: {hasNextPage: false}, nodes: [{path: "src/hopper/parser.ts"}]}
    [nil, page.merge(pageInfo: {hasNextPage: true}), page.merge(totalCount: 2),
     page.merge(nodes: [nil]), page.merge(totalCount: 0, nodes: [])].each do |files|
      calls = []
      request = lambda do |path, *|
        calls << path
        next '["CHANGELOG.md"]' unless path == "graphql"

        JSON.generate(state: "OPEN", title: "fix: explain a parser error", label_count: 1,
                      labels: ["bug"], linked_issues: [], changed_files: 1, files: files)
      end
      TriageLabels.apply(repo: "example/rea", number: 12, is_pr: true, request: request)
      assert_equal ["graphql", "repos/example/rea/pulls/12/files?per_page=100"], calls
    end
  end

  def test_pr_adds_only_missing_labels_from_all_pages_and_local_closing_issues
    calls = []
    item = {state: "OPEN", title: "fix: correct the observations", label_count: 2, labels: ["bug", "P1: high"]}
    replies = [
      [
        JSON.generate(item.merge(linked_issues: [{repo: "Example/rea", labels: ["area: evidence", "false completeness"]}])),
        JSON.generate(item.merge(linked_issues: [{repo: "elsewhere/project", labels: ["area: native"]}])),
        JSON.generate(item.merge(linked_issues: [{repo: "example/rea", labels: ["area: mcp"]}]))
      ].join("
"),
      [JSON.generate(["src/hopper/queue.ts"]), JSON.generate(["src/ghidra/reader.ts"])].join("
"),
      "[]"
    ]
    request = lambda do |*args|
      calls << args
      replies.shift || flunk("unexpected request")
    end
    capture_io { TriageLabels.apply(repo: "example/rea", number: 12, is_pr: true, request: request) }
    assert_empty replies
    assert_equal "graphql", calls[0].first
    assert_includes calls[0], "--paginate"
    assert_equal "repos/example/rea/pulls/12/files?per_page=100", calls[1].first
    assert_includes calls[1], "--paginate"
    assert_equal ["repos/example/rea/issues/12/labels", "--method", "POST",
                  "-f", "labels[]=provider: hopper", "-f", "labels[]=provider: ghidra",
                  "-f", "labels[]=area: evidence", "-f", "labels[]=area: mcp"], calls.last
  end

  def test_pr_recovers_all_existing_labels_when_the_graphql_page_is_partial
    paths = []
    request = lambda do |path, *|
      paths << path
      case path
      when "graphql"
        JSON.generate(state: "OPEN", title: "fix: explain a parser error", label_count: 2,
                      labels: ["area: mcp"], linked_issues: [])
      when "repos/example/rea/issues/12"
        JSON.generate(state: "open", title: "fix: explain a parser error", labels: [{name: "area: mcp"}, {name: "bug"}])
      when "repos/example/rea/pulls/12/files?per_page=100"
        '["CHANGELOG.md"]'
      else
        flunk("unexpected request: #{path}")
      end
    end
    TriageLabels.apply(repo: "example/rea", number: 12, is_pr: true, request: request)
    assert_equal ["graphql", "repos/example/rea/issues/12", "repos/example/rea/pulls/12/files?per_page=100"], paths
  end

  def test_workflow_run_resolves_fork_prs_using_current_head_identity
    run = {
      "event" => "pull_request",
      "head_repository" => {"id" => 12, "owner" => {"login" => "contributor"}},
      "head_branch" => "fix/labels",
      "head_sha" => "current",
      "pull_requests" => []
    }
    candidates = [
      [25, "open", 1, 12, "fix/labels", "current"],
      [26, "open", 1, 12, "fix/labels", "current"],
      [27, "open", 1, 12, "fix/labels", "previous"],
      [28, "open", 1, 13, "fix/labels", "current"],
      [29, "open", 1, 12, "other/branch", "current"],
      [30, "open", 2, 12, "fix/labels", "current"],
      [31, "closed", 1, 12, "fix/labels", "current"]
    ]
    request = lambda do |*args|
      assert_equal ["repos/example/rea/pulls", "--method", "GET"], args.first(3)
      assert_includes args, "head=contributor:fix/labels"
      assert_includes args, "state=open"
      assert_includes args, "--paginate"
      candidates.map { |candidate| JSON.generate(candidate) }.join("\n")
    end

    assert_equal [25, 26], TriageLabels.pr_numbers("example/rea", 1, run, request)
  end

  def test_workflow_run_ignores_non_pr_events_and_removed_forks
    request = ->(*) { flunk("unexpected request") }
    assert_empty TriageLabels.pr_numbers("example/rea", 1, {"event" => "push"}, request)
    assert_empty TriageLabels.pr_numbers("example/rea", 1, {"event" => "pull_request", "head_repository" => nil}, request)
  end

  def test_recent_pull_request_search_is_open_repository_scoped_and_paginated
    since = Time.iso8601("2026-01-02T04:05:06+01:00")
    request = lambda do |*args|
      assert_equal ["search/issues", "--method", "GET"], args.first(3)
      assert_includes args, "q=repo:example/rea is:pr is:open updated:>=2026-01-02T03:05:06Z"
      assert_includes args, "--paginate"
      "[false, [40, 41]]\n[false, [41, 42]]\n"
    end

    assert_equal [40, 41, 42], TriageLabels.recent_pr_numbers("example/rea", since, request)
    assert_empty TriageLabels.recent_pr_numbers("example/rea", since, ->(*) { "[false, []]\n" })
  end

  def test_recent_pull_request_search_reports_incomplete_results
    request = ->(*) { "[true, [40]]\n" }
    error = assert_raises(RuntimeError) do
      TriageLabels.recent_pr_numbers("example/rea", Time.now, request)
    end
    assert_match(/incomplete results/, error.message)
  end
end
