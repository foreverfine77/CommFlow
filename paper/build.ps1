$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
Push-Location $project
try {
    $output = 'output/pdf/CommFlow-manuscript.pdf'
    New-Item -ItemType Directory -Path (Split-Path $output -Parent) -Force | Out-Null
    $arguments = @(
        'paper-draft.md', '--standalone', '--number-sections',
        '--metadata-file=paper/pdf.yaml', '--bibliography=paper/references.bib',
        '--citeproc', '--lua-filter=paper/number-equations.lua', '--pdf-engine=xelatex', '--resource-path=.', "--output=$output"
    )
    if (Test-Path -LiteralPath 'paper/authors.yaml') {
        $arguments += '--metadata-file=paper/authors.yaml'
    }
    & pandoc @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Pandoc failed to build the manuscript' }
    Write-Output (Resolve-Path -LiteralPath $output).Path
} finally {
    Pop-Location
}

