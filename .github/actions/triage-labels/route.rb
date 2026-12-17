# frozen_string_literal: true

require "json"
require "open3"
require "time"
require "yaml"

module TriageLabels
  CONFIG = File.expand_path("../../labeler.yml", __dir__)

  def self.for_issue(config, title, body)
    type = title[/\A\[([a-z]+)\]/i, 1]&.downcase
    # GitHub renders a dropdown as a level-three heading and one answer line.
    area = body.to_s[/^### Area[ \t]*\r?\n(?:[ \t]*\r?\n)*([^\r\n]+)/, 1]&.strip
    labels = [config.fetch("issue_types")[type], config.fetch("issue_areas")[area]].compact
    # Only the leading subject (e.g. "[Perf] Ghidra ...") identifies a provider.
    provider = title[/\A(?:\[[^\]]+\]\s*)?([a-z0-9]+)\b/i, 1]&.downcase
    labels << "provider: #{provider}" if config.fetch("providers").include?(provider)
    labels
  end

  def self.for_pr(config, title, files, linked_labels)
    conventional = /\A([a-z]+)(?:\(([a-z0-9._\/-]+)\))?!?: .+/.match(title)
    type, scope = conventional&.captures
    labels = [config.fetch("pr_types")[type], config.fetch("pr_scopes")[scope]].compact
    providers = config.fetch("providers")
    labels << "provider: #{scope}" if providers.include?(scope)

    config.fetch("paths").each do |label, patterns|
      matches = patterns.any? do |pattern|
        files.any? do |path|
          pattern.end_with?("/") ? path.start_with?(pattern) : File.fnmatch?(pattern, path, File::FNM_PATHNAME)
        end
      end
      labels << label if matches
    end
    files.each do |path|
      provider = path[%r{\A(?:src|bridge|tests/boundary(?:/providers)?)/([^/]+)/}, 1]
      labels << "provider: #{provider}" if providers.include?(provider)
    end
    # Closing issue links can identify the product area of a parser-only fix.
    labels.concat(linked_labels.grep(/\A(?:area|provider): /)).uniq
  end

  def self.api(*args, retry_connection: false, capture: Open3.method(:capture3), wait: Kernel.method(:sleep))
    loop do
      output, error, status = capture.call("gh", "api", *args)
      $stderr.write(error)
      return output if status.success?

      unless retry_connection && error.lines.first&.chomp == "error connecting to api.github.com"
        raise "GitHub API request failed (exit #{status.exitstatus})"
      end

      retry_connection = false
      warn "Retrying GitHub API read after a connection failure"
      wait.call(1)
    end
  end

  def self.read_api(*args)
    api(*args, retry_connection: true)
  end

  def self.pr_label_inputs(repo, number, request)
    owner, name = repo.split("/", 2)
    query = <<~GRAPHQL
      query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            state
            title
            changedFiles
            files(first: 100) { totalCount nodes { path } pageInfo { hasNextPage } }
            labels(first: 100) { totalCount nodes { name } }
            closingIssuesReferences(first: 100, after: $endCursor) {
              nodes { repository { nameWithOwner } labels(first: 100) { nodes { name } } }
              pageInfo { endCursor hasNextPage }
            }
          }
        }
      }
    GRAPHQL
    projection = <<~JQ
      .data.repository.pullRequest | {
        state, title, label_count: .labels.totalCount, labels: [.labels.nodes[].name],
        changed_files: .changedFiles, files: .files,
        linked_issues: [.closingIssuesReferences.nodes[] | {repo: .repository.nameWithOwner, labels: [.labels.nodes[].name]}]
      } | @json
    JQ
    pages = request.call("graphql", "-f", "query=#{query}", "-f", "owner=#{owner}", "-f", "name=#{name}",
                         "-F", "number=#{number}", "--paginate", "--jq", projection)
    rows = pages.lines.map { |line| JSON.parse(line) }
    item = rows.fetch(0)
    return unless item.fetch("state") == "OPEN"

    title = item.fetch("title")
    existing = item.fetch("labels")
    if existing.length != item.fetch("label_count")
      issue = JSON.parse(request.call("repos/#{repo}/issues/#{number}"))
      return unless issue.fetch("state") == "open"

      title = issue.fetch("title")
      existing = issue.fetch("labels").map { |label| label.fetch("name") }
    end
    linked_labels = rows.flat_map do |page|
      page.fetch("linked_issues").flat_map do |issue|
        issue.fetch("repo").casecmp?(repo) ? issue.fetch("labels") : []
      end
    end
    page = item["files"]
    paths = page&.dig("nodes")&.map { |node| node&.dig("path") }
    if paths && page.dig("pageInfo", "hasNextPage") == false &&
       paths.length == page["totalCount"] && paths.length == item["changed_files"] &&
       paths.all? { |path| path.is_a?(String) }
      files = paths
    else
      pages = request.call("repos/#{repo}/pulls/#{number}/files?per_page=100", "--paginate",
                           "--jq", "[.[].filename] | @json")
      files = pages.each_line.flat_map { |line| JSON.parse(line) }
    end
    {title: title, labels: existing, linked_labels: linked_labels, files: files}
  end

  def self.pr_numbers(repo, repository_id, run, request)
    head_repository = run["head_repository"]
    return [] unless run["event"] == "pull_request" && head_repository

    owner = head_repository.fetch("owner").fetch("login")
    branch = run["head_branch"]
    sha = run["head_sha"]
    return [] unless branch && sha

    candidates = request.call("repos/#{repo}/pulls", "--method", "GET", "-f", "state=open",
                              "-f", "head=#{owner}:#{branch}", "-f", "per_page=100", "--paginate", "--jq",
                              ".[] | [.number, .state, .base.repo.id, .head.repo.id, .head.ref, .head.sha] | @json")
    # Fork runs can omit pull_requests. Match current API data to the run's head identity.
    identity = ["open", repository_id, head_repository.fetch("id"), branch, sha]
    candidates.each_line.filter_map do |line|
      number, *candidate_identity = JSON.parse(line)
      Integer(number) if candidate_identity == identity
    end
  end

  def self.recent_pr_numbers(repo, since, request)
    query = "repo:#{repo} is:pr is:open updated:>=#{since.utc.iso8601}"
    pages = request.call("search/issues", "--method", "GET", "-f", "q=#{query}",
                         "-f", "per_page=100", "--paginate", "--jq",
                         "[.incomplete_results, [.items[].number]] | @json")
    pages.each_line.flat_map do |page|
      incomplete, numbers = JSON.parse(page)
      raise "GitHub returned incomplete results for recently updated pull requests" if incomplete
      numbers.map { |number| Integer(number) }
    end.uniq
  end

  def self.apply(repo:, number:, is_pr:, request: nil)
    read = request || method(:read_api)
    config = YAML.safe_load_file(CONFIG)
    issue_path = "repos/#{repo}/issues/#{number}"
    if is_pr
      item = pr_label_inputs(repo, number, read)
      return unless item

      labels = for_pr(config, item.fetch(:title), item.fetch(:files), item.fetch(:linked_labels))
      existing = item.fetch(:labels)
    else
      item = JSON.parse(read.call(issue_path))
      return unless item.fetch("state") == "open"

      labels = for_issue(config, item.fetch("title"), item["body"])
      existing = item.fetch("labels").map { |label| label.fetch("name") }
    end
    missing = labels - existing
    return if missing.empty?

    # The additive endpoint preserves labels written concurrently by maintainers or other automation.
    (request || method(:api)).call("#{issue_path}/labels", "--method", "POST", *missing.flat_map { |label| ["-f", "labels[]=#{label}"] })
    puts "Added labels to ##{number}: #{missing.join(", ")}"
  end
end

if $PROGRAM_NAME == __FILE__
  repo = ENV.fetch("GITHUB_REPOSITORY")
  event_name = ENV.fetch("GITHUB_EVENT_NAME")
  event = JSON.parse(File.read(ENV.fetch("GITHUB_EVENT_PATH"))) unless event_name == "schedule"
  numbers = case event_name
            when "issues"
              [Integer(event.fetch("issue").fetch("number"))]
            when "workflow_run"
              repository_id = Integer(ENV.fetch("GITHUB_REPOSITORY_ID"))
              TriageLabels.pr_numbers(repo, repository_id, event.fetch("workflow_run"), TriageLabels.method(:read_api))
            when "schedule"
              # Overlap runs so a delayed search index or skipped run can recover on the next pass.
              TriageLabels.recent_pr_numbers(repo, Time.now - 3 * 60 * 60, TriageLabels.method(:read_api))
            else
              []
            end
  numbers.each do |number|
    TriageLabels.apply(repo: repo, number: number, is_pr: event_name != "issues")
  end
end
