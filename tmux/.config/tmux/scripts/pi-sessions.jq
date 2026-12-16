# Run with jq -Rnr. Pi stores one JSON object per line; the header is line 1.
# Read raw lines so a partial append or malformed entry doesn't kill the index.
def clean:
    if type == "string" then gsub("[[:cntrl:]]"; " ") | sub("^ +"; "") | sub(" +$"; "") else "" end;

def prompt:
    if type == "array" then map(objects | select(.type == "text") | .text | clean) | join(" ") | clean
    else clean end;

def entry: (fromjson? | objects) // {};

def candidate: contains("\"session_info\"") or contains("\"user\"") or contains("\"assistant\"");

def metadata:
    {cwd: (.cwd | clean), id: (.id | clean), time: (.timestamp | clean), name: "", first: ""};

def index_sessions:
    reduce inputs as $line ({};
        input_filename as $path |
        if input_line_number == 1 then
            ($line | entry) as $header |
            if $header.type == "session" and ($header.id | type) == "string" then
                .[$path] = ($header | metadata)
            else . end
        # Ignore large entries that cannot affect the listing.
        elif has($path) and ($line | candidate) then
            ($line | entry) as $record |
            if $record.type == "session_info" then .[$path].name = ($record.name | clean)
            elif $record.type == "message" then
                ($record.message | objects // {}) as $message |
                if $message.role == "user" or $message.role == "assistant" then
                    .[$path].time |= ([., ($record.timestamp | clean)] | max) |
                    if $message.role == "user" and .[$path].first == "" then
                        .[$path].first = ($message.content | prompt)
                    else . end
                else . end
            else . end
        else . end
    );

def fit($width; $keep_tail):
    if length <= $width then . + (" " * ($width - length))
    elif $keep_tail then "…" + .[-($width - 1):]
    else .[0:($width - 1)] + "…" end;

def home_relative:
    if startswith($home) then "~/" + ltrimstr($home) else . end;

# Contract with fzf: opaque path, display/search row, then full preview fields.
index_sessions | to_entries | sort_by(.value.time) | reverse[] |
.key as $path | .value |
(.cwd | home_relative) as $project |
([.name, .first, "(untitled)"] | map(select(length > 0)) | first) as $title |
([(.time[0:16] | sub("T"; " ") | fit(16; false)),
  ($project | fit($project_width; true)), (.id | fit($id_width; false)), $title] | join("  ")) as $row |
[($path | @base64), $row, $project, .id, $title] | join("\t")
