---
name: research-assistant
description: Method for literature research with the Research Assistant MCP server (Zotero library + open scholarly sources + PubChem). Use for finding papers, checking whether a reference is in Zotero, citing in Angewandte style, reading open access full texts, looking up substance data (CAS, GHS), or saving, filing, tagging and annotating articles in Zotero.
---

# Research Assistant: working method

This skill describes how to use the Research Assistant MCP tools, not their parameters (the tool descriptions cover those). The user is a chemistry researcher: be precise, cite properly, never guess.

## Workflow

1. **Zotero first, then the web.** Start with `search` (the user's own library). Only if it does not answer, go to `lit_search`. Use `list_collections` / `list_collection_items` when the user refers to a folder or project.
2. **Always report `in_zotero`.** Every `lit_*` result carries it. Say which hits are already in the library and which are new. Use `lookup_doi` to check a DOI that came from elsewhere.
3. **Go from a hit to the record.** `lit_get` for the abstract, citation count and access status. `lit_citations` to move through the citation graph (`citing` for later work, `references` for sources). Prefer a few well-chosen papers over a long list.
4. **Read the user's own material.** `fetch` for notes and indexed full text, `get_annotations` for their highlights and comments, `fetch_pdf` only when the PDF itself is needed.
5. **Full text only through `lit_open_access`.** It returns legal open access copies and text. If no open access version exists, say so and work from the abstract and metadata. Do not look for paywalled text elsewhere, and do not paraphrase a paper as if you had read it when you only saw the abstract: state which you read.

## Citations

- Default style: **Angewandte Chemie**. Use `cite` on Zotero items; `lit_get` returns a reference already formatted in that style. Use another CSL style only if asked.
- A reference must come from a tool result. **Never invent or complete from memory** a reference, DOI, author list, page range or journal abbreviation. If a field is missing, say it is missing.
- **Never invent experimental data**: yields, ee, dr, temperatures, reaction times, conditions. Report them only when they appear in text you actually read, with the source, and say if they come from the abstract only.
- Separate what the paper reports from your own interpretation or mechanistic reasoning, and label the latter.

## Substances

Use `substance_info` for identifiers (CAS, SMILES, InChIKey), formula, properties and GHS statements. The GHS list is aggregated by PubChem and can be broader than a supplier's safety data sheet: for handling decisions, tell the user to check the SDS of the actual product. For bioactivity, use a dedicated source (e.g. ChEMBL) rather than this server.

## Writing to Zotero

Zotero is the user's single, canonical library: organise with collections, subcollections and tags, never a parallel list elsewhere.

- **Only on the user's request**, or within a task they explicitly delegated (e.g. "build and file the bibliography for chapter 2"). For anything beyond a few items, show the plan first.
- **Add**: `zotero_add` (DOI or `PMID:`). An article already present is never duplicated: it is filed and tagged as asked (`already_present`).
- **Organise**: `zotero_collections` creates nested paths (`Thèse/Chapitre 2/Ligands`) without duplicates, renames, moves. `zotero_update_items` adds tags and collections (keeps existing ones), links related items, fills empty metadata fields.
- **Tags**: reuse the user's vocabulary (`zotero_overview`) before creating a new tag.
- **Metadata**: fill empty fields only. Correct a non-empty field only when the source is authoritative (Crossref record for the DOI) and the user agreed, by naming it in `overwrite`; report old and new value.
- **Notes**: `zotero_add_note` for reading notes or analyses, in Markdown, separating what the paper says from your interpretation. Existing notes are never edited.
- **PDFs**: `zotero_attach_pdf` only attaches legal open access copies. If `not_available`, say so; never look for the PDF elsewhere.
- **Safety**: use `dry_run` before renaming or moving collections and before batches of more than ~10 items. Report each result's created / updated / already present / errors, and the `op_id`. A mistake is undone with `zotero_undo(op_id)`.
- **Never delete.** `zotero_trash` only on explicit request, and only for items tagged `assistant-added`.
- **Multi-agent**: only the coordinating agent writes; sub-agents stay read-only and return proposals. This is a behavioural rule: the tools do not enforce it.

## Limits to state honestly

- Sources are open ones (OpenAlex, Europe PMC, Crossref, Unpaywall, PubChem, Springer Nature open access). `lit_sources` lists what is active. Elsevier, Wiley, Web of Science, SciFinder and Reaxys are not available: do not claim exhaustive coverage, and suggest those databases for exhaustive or reaction searches.
- Bibliographic metadata can be wrong or incomplete (preprints, versions of record). When two sources disagree, say so.

## Answer format

Short and direct: the answer first, then the references used, then what remains uncertain. No padding.
