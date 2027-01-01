import { tokenize } from "@aeon/lexer";
import { parse } from "@aeon/parser";
import { BUILTIN_CLARIFIER_RULES, CLARIFIER_VALUE_KINDS, MAX_PROFILE_CLARIFIER_VALUES, compile, createProfile, loadProfileContract } from "@aeon/profiles";
import { MAX_PROFILE_BYTES } from "./profile-controls.mjs";
import { addProfileEntry, hasProfileFieldComments, indexProfileSource, removeProfileEntry, writeProfileField } from "./profile-editor-source.mjs";

const dialog = document.querySelector("#profile-editor");
const get = name => dialog.querySelector(`[data-profile-editor-${name}]`);
const fields = get("fields");
const body = dialog.querySelector(".profile-editor-body");
const sectionTabList = fields.querySelector('[role="tablist"]');
const sectionTabs = [...sectionTabList.querySelectorAll('[role="tab"]')];
const sections = [...fields.querySelectorAll('[role="tabpanel"]')];
const formHelp = get("form-help");
const source = get("source");
const sample = get("sample");
const status = get("status");
const notice = get("notice");
const result = get("result");
const run = get("run");
const download = get("download");
const saveDraft = get("save-draft");
const fileInput = get("file");
const views = [...dialog.querySelectorAll("[data-profile-editor-view]")];
const panels = [...dialog.querySelectorAll("[data-profile-editor-panel]")];
const encoder = new TextEncoder();

let draft;
let starterSource;
let sourceIndex;
let formCurrent = false;
let revision = 0;

function validate(text) {
  if (encoder.encode(text).length > MAX_PROFILE_BYTES) {
    return { policy: undefined, error: "The profile exceeds 256 KiB." };
  }
  try {
    return { policy: loadProfileContract(text, { target: "legacy" }), error: undefined };
  } catch (error) {
    return { policy: undefined, error: error.message };
  }
}

function setNotice(message = "", isError = false) {
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle("is-error", isError);
}

function clearResult() {
  result.hidden = true;
  result.textContent = "";
}

function updateStatus() {
  download.disabled = run.disabled = !draft?.policy;
  saveDraft.hidden = !draft?.error;
  const changed = draft?.text !== draft?.originalText;
  status.textContent = draft?.error ?? (draft?.policy
    ? `${draft.policy.id} · v${draft.policy.version} · ${changed ? "Edited draft" : "Valid contract"}` : "");
  status.classList.toggle("is-error", Boolean(draft?.error));
}

function syncSource(text, fromForm, validation = validate(text)) {
  revision++;
  Object.assign(draft, { text, ...validation });
  setNotice();
  clearResult();
  if (fromForm) {
    source.value = text;
    if (draft.policy) sourceIndex = indexProfileSource(text, { parse, tokenize });
  } else {
    formCurrent = false;
  }
  updateStatus();
}

function labelWithScope(label, scope) {
  const text = document.createElement("span");
  const note = document.createElement("small");
  note.className = "profile-editor-scope";
  note.textContent = scope;
  text.append(label, " ", note);
  return text;
}

function makeField(parent, label, path, { choices, choicesOnFocus, multiline, minimum, maximum = MAX_PROFILE_CLARIFIER_VALUES, fallback, changeSource, metadata } = {}) {
  const node = sourceIndex.fields.get(path);
  const initialValue = node?.value ?? fallback;
  let savedValue = initialValue;
  const checkbox = typeof initialValue === "boolean";
  const wrapper = document.createElement("label");
  wrapper.className = checkbox ? "profile-editor-checkbox" : "profile-editor-field";
  const input = document.createElement(choices ? "select" : multiline ? "textarea" : "input");
  const numeric = minimum !== undefined;
  if (numeric) {
    input.type = "number";
    input.min = String(minimum);
    input.max = String(maximum);
    input.required = true;
  }
  if (choicesOnFocus) {
    // Keep one menu's full choice list in the DOM while it is being edited.
    const retainSelection = value => input.replaceChildren(new Option(choices[value], value));
    retainSelection(initialValue);
    input.addEventListener("focus", () => {
      const selected = input.value;
      input.replaceChildren();
      for (const [value, name] of Object.entries(choices)) input.add(new Option(name, value));
      input.value = selected;
    });
    input.addEventListener("blur", () => retainSelection(input.value));
  } else if (choices) {
    for (const [value, name] of Object.entries(choices)) input.add(new Option(name, value));
  }
  const fieldLabel = metadata ? labelWithScope(label, "Metadata") : label;
  if (checkbox) {
    input.type = "checkbox";
    input.checked = initialValue;
    wrapper.append(input, fieldLabel);
  } else {
    input.value = initialValue ?? "";
    input.spellcheck = false;
    if (multiline) input.rows = 2;
    wrapper.append(fieldLabel, input);
  }
  if (hasProfileFieldComments(node, sourceIndex.comments)) {
    input.disabled = true;
    const hint = document.createElement("small");
    hint.textContent = "Edit in Source to preserve comments in this field.";
    wrapper.append(hint);
  }
  input.addEventListener("change", () => {
    if (choices && input.value === "") {
      if (!applyRuleChange(input, index => removeProfileEntry(draft.text, index, index.bindingsByPath.get(path)))) {
        input.value = node?.value ?? "";
      }
      return;
    }
    if (numeric && !input.checkValidity()) {
      setNotice(input.validationMessage, true);
      input.value = String(savedValue);
      return;
    }
    const value = checkbox ? input.checked : numeric ? input.valueAsNumber : input.value;
    if (changeSource) {
      if (!applyRuleChange(input, index => changeSource(index, value))) input.checked = initialValue;
      return;
    }
    try {
      // Earlier form edits can invalidate a policy while leaving its source editable.
      const index = draft.policy ? sourceIndex : indexProfileSource(draft.text, { parse, tokenize });
      const text = fallback === undefined ? writeProfileField(draft.text, index, path, value)
        : writeNamedShapeField(draft.text, index, path, value);
      if (text !== draft.text) syncSource(text, true);
      if (numeric) savedValue = value;
    } catch (error) {
      if (numeric) input.value = String(savedValue);
      setNotice(error.message, true);
    }
  });
  parent.append(wrapper);
}

function fieldHelp(parent, help) {
  const text = document.createElement("p");
  text.textContent = help;
  parent.append(text);
}

function fieldGroup(parent, title, build, { help, scope } = {}) {
  const details = document.createElement("details");
  const ancestor = parent.closest("[data-profile-group]");
  details.dataset.profileGroup = `${ancestor.dataset.profileGroup}/${title}`;
  const summary = document.createElement("summary");
  summary.append(scope ? labelWithScope(title, scope) : title);
  const group = document.createElement("div");
  group.className = "profile-editor-fields";
  if (help) fieldHelp(group, help);
  details.append(summary, group);
  parent.append(details);
  build(group);
}

function applyRuleChange(trigger, change, addedGroup) {
  try {
    const index = indexProfileSource(draft.text, { parse, tokenize });
    const text = change(index);
    const validation = validate(text);
    if (!validation.policy) throw new Error(validation.error);
    const openGroups = new Set([...fields.querySelectorAll("details[open]")].map(group => group.dataset.profileGroup));
    const groupPath = trigger.closest("[data-profile-group]").dataset.profileGroup;
    syncSource(text, true, validation);
    formCurrent = false;
    renderForm();
    const groups = [...fields.querySelectorAll("[data-profile-group]")];
    for (const group of groups) {
      if (group.matches("details")) group.open = openGroups.has(group.dataset.profileGroup);
    }
    const focusGroup = groups.find(group => group.dataset.profileGroup === groupPath)
      ?? groups.find(group => group.dataset.profileGroup === groupPath.slice(0, groupPath.lastIndexOf("/")));
    const added = addedGroup && groups.find(group => group.dataset.profileGroup === `${groupPath}/${addedGroup}`);
    if (added) {
      added.open = true;
      added.querySelector("input, select").focus();
    } else {
      const target = trigger.closest("form") && focusGroup?.querySelector("form input, form select");
      (target ?? focusGroup?.querySelector(":scope > summary") ?? focusGroup)?.focus({ preventScroll: true });
    }
    return true;
  } catch (error) {
    setNotice(error.message, true);
    return false;
  }
}

function ruleButton(parent, label, action, text = label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "playground-examples-button profile-editor-rule-button";
  button.textContent = text;
  if (text !== label) {
    button.setAttribute("aria-label", label);
    button.title = label;
  }
  button.addEventListener("click", () => applyRuleChange(button, action));
  parent.append(button);
}

function ruleAdder(parent, label, buttonLabel, action, { choices, openAddedGroup, bases } = {}) {
  const form = document.createElement("form");
  form.className = "profile-editor-rule-adder";
  const field = document.createElement("label");
  field.className = "profile-editor-field";
  const input = document.createElement(choices ? "select" : "input");
  input.required = true;
  if (choices) {
    input.add(new Option("Choose a shape", ""));
    for (const choice of choices) input.add(new Option(choice, choice));
  } else {
    input.spellcheck = false;
  }
  const add = document.createElement("button");
  add.className = "playground-examples-button profile-editor-rule-button";
  add.type = "submit";
  add.textContent = buttonLabel;
  field.append(label, input);
  form.append(field);
  let base;
  if (bases) {
    const baseField = document.createElement("label");
    baseField.className = "profile-editor-field";
    base = document.createElement("select");
    base.required = true;
    base.add(new Option("Choose a shape", ""));
    for (const name of bases) base.add(new Option(name, name));
    baseField.append("Base shape", base);
    form.append(baseField);
  }
  form.append(add);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const value = input.value.trim();
    if (value) applyRuleChange(add, index => action(index, value, base?.value), openAddedGroup ? value : undefined);
  });
  parent.append(form);
}

function optionalText(parent, label, path, options) {
  if (sourceIndex.bindingsByPath.has(path)) {
    makeField(parent, label, path, options);
    ruleButton(parent, `Remove ${label.toLowerCase()}`, index =>
      removeProfileEntry(draft.text, index, index.bindingsByPath.get(path)));
    return;
  }
  ruleButton(parent, `Add ${label.toLowerCase()}`, index => {
    const separator = path.lastIndexOf(".");
    return separator < 0 ? writeProfileField(draft.text, index, path, "")
      : addProfileEntry(draft.text, index, path.slice(0, separator), path.slice(separator + 1), "");
  });
}

function genericList(parent, label, key, help) {
  const path = `generic_admission.${key}`;
  fieldGroup(parent, label, group => {
    const entries = sourceIndex.fields.get(path).elements;
    if (entries.length) {
      const list = document.createElement("ul");
      list.className = "profile-editor-rule-list";
      for (const [position, entry] of entries.entries()) {
        const item = document.createElement("li");
        const name = document.createElement("code");
        name.textContent = entry.value;
        item.append(name);
        ruleButton(item, `Remove ${entry.value}`, index =>
          removeProfileEntry(draft.text, index, index.fields.get(path).elements[position]), "×");
        list.append(item);
      }
      group.append(list);
    }
    ruleAdder(group, "Name to add", "Add name", (index, name) => addProfileEntry(draft.text, index, path, undefined, name));
  }, { help });
}

function customGenericScope(parent) {
  const { customLabels, customDatatypes } = draft.policy.genericAdmission;
  const path = "generic_admission.custom_datatypes";
  const label = document.createElement("label");
  label.className = "profile-editor-field";
  const select = document.createElement("select");
  select.add(new Option("Disabled", "off"));
  select.add(new Option("Any custom datatype", "all"));
  select.add(new Option("Only listed datatypes", "listed"));
  const current = customLabels ? (customDatatypes === undefined ? "all" : "listed") : "off";
  select.value = current;
  label.append("Custom datatype generics", select);
  parent.append(label);

  const listLabel = "Allowed custom datatype names";
  select.addEventListener("change", () => {
    const scope = select.value;
    const changed = applyRuleChange(select, index => {
      let text = draft.text;
      const list = index.bindingsByPath.get(path);
      if (scope === "listed" && !list) text = addProfileEntry(text, index, "generic_admission", "custom_datatypes", []);
      if (scope === "all" && list) text = removeProfileEntry(text, index, list);
      const updated = text === draft.text ? index : indexProfileSource(text, { parse, tokenize });
      return writeProfileField(text, updated, "generic_admission.custom_labels", scope !== "off");
    }, scope === "listed" ? listLabel : undefined);
    if (!changed) select.value = current;
  });

  if (current === "listed") {
    genericList(parent, listLabel, "custom_datatypes", "Add names such as Box. An empty list allows no custom datatype to take arguments.");
  }
}

const shapeLabels = {
  ordered: "Order matters",
  heterogeneous: "Allows mixed value types",
  unique: "Elements must be unique",
  fixed_length: "Has a fixed length",
  mixed_content: "Allows mixed scalar and structural content"
};

const shapeDefaults = {
  list: { ordered: false, heterogeneous: true, unique: false, fixed_length: false },
  tuple: { ordered: true, heterogeneous: true, unique: false, fixed_length: true },
  object: { ordered: false, heterogeneous: true },
  node: { ordered: true, heterogeneous: true, mixed_content: true }
};

function writeNamedShapeField(text, index, path, value) {
  if (index.fields.has(path)) return writeProfileField(text, index, path, value);
  const dot = path.lastIndexOf(".");
  return addProfileEntry(text, index, path.slice(0, dot), path.slice(dot + 1), value);
}

function renderNamedShape(parent, record, name, rule) {
  const path = `${record}.${name}`;
  fieldGroup(parent, name, group => {
    fieldHelp(group, `Base shape: ${rule.base}`);
    makeField(group, shapeLabels.ordered, `${path}.ordered`, { fallback: rule.ordered, metadata: true });
    makeField(group, shapeLabels.heterogeneous, `${path}.heterogeneous`, { fallback: rule.heterogeneous });
    if (record === "collections") {
      makeField(group, shapeLabels.unique, `${path}.unique`, { fallback: rule.unique });
      makeField(group, shapeLabels.fixed_length, `${path}.fixed_length`, {
        fallback: rule.fixedLength,
        changeSource(index, fixed) {
          const text = writeNamedShapeField(draft.text, index, `${path}.fixed_length`, fixed);
          const updated = indexProfileSource(text, { parse, tokenize });
          return fixed ? writeNamedShapeField(text, updated, `${path}.length`, 0)
            : removeProfileEntry(text, updated, updated.bindingsByPath.get(`${path}.length`));
        }
      });
      if (rule.fixedLength) makeField(group, "Required length", `${path}.length`, { minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
    } else if (rule.base === "node") {
      makeField(group, "Child content", `${path}.child_content`, {
        choices: { any: "Any", scalar: "Scalars only", structural: "Structural only" }, fallback: rule.childContent
      });
      makeField(group, "Unique scalar values and child tags", `${path}.unique_children`, { fallback: rule.uniqueChildren });
    }
    ruleButton(group, `Remove ${name} rules`, index => removeProfileEntry(draft.text, index, index.bindingsByPath.get(path)));
  }, { scope: "Test rules" });
}

const clarifierLabels = {
  none: "None",
  radix_base: "Radix base",
  separator_chars: "Separator characters",
  encoding_name: "Encoding name"
};

const clarifierValueChoices = Object.fromEntries(CLARIFIER_VALUE_KINDS.map(kind => [kind, `${kind[0].toUpperCase()}${kind.slice(1)}`]));

function customClarifierRules(parent, rules) {
  fieldGroup(parent, "Custom clarifier rules", group => {
    for (const name of Object.keys(rules)) {
      fieldGroup(group, name, row => {
        const path = `clarifier_rules.${name}`;
        makeField(row, "Value type", `${path}.value_kind`, { choices: clarifierValueChoices });
        makeField(row, "Minimum values", `${path}.min_count`, { minimum: 0 });
        makeField(row, "Maximum values", `${path}.max_count`, { minimum: 1 });
        ruleButton(row, `Remove ${name} clarifier rule`, index =>
          removeProfileEntry(draft.text, index, index.bindingsByPath.get(path)));
      });
    }
    ruleAdder(group, "Rule name", "Add clarifier rule", (index, name) => {
      const rule = { value_kind: "string", min_count: 0, max_count: 1 };
      return index.fields.has("clarifier_rules")
        ? addProfileEntry(draft.text, index, "clarifier_rules", name, rule)
        : addProfileEntry(draft.text, index, "", "clarifier_rules", { [name]: rule });
    }, { openAddedGroup: true });
  }, { help: "Choose a custom rule from a datatype’s Clarifier rule menu. A minimum of zero allows the brackets to be omitted." });
}

function formSection(name, build, help) {
  const section = sections.find(panel => panel.dataset.profileGroup === name);
  if (help) fieldHelp(section, help);
  build(section);
}

function renderForm() {
  if (formCurrent) return;
  for (const section of sections) section.replaceChildren();
  fields.hidden = !draft?.policy;
  formHelp.hidden = Boolean(draft?.policy);
  if (!draft?.policy) {
    formHelp.textContent = draft ? "Open Source to inspect or fix the contract." : "Open a profile or start from GP.";
    return;
  }

  sourceIndex = indexProfileSource(draft.text, { parse, tokenize });
  formSection("details", group => {
    makeField(group, "Profile ID", "profile_id");
    makeField(group, "Artifact version", "profile_version", { metadata: true });
    optionalText(group, "Description", "description", { multiline: true, metadata: true });
  }, `Targets ${draft.policy.coreId}. The profile ID aeon.gp.profile.v1 selects GP’s closed generic value rules.`);
  formSection("defaults", group => {
    makeField(group, "Validation mode", "mode_default", {
      choices: { "": "Inherit runtime default", strict: "Strict", transport: "Transport" }
    });
    makeField(group, "Datatype policy", "datatype_policy_default", {
      choices: { "": "Inherit runtime default", reserved_only: "Reserved datatypes only", allow_custom: "Allow custom datatypes" }
    });
  }, "Test uses these defaults to validate the sample.");
  formSection("generics", group => {
    customGenericScope(group);
    genericList(group, "Reserved datatypes that accept generics", "reserved_datatypes");
    genericList(group, "Fallback value kinds for custom generics", "custom_value_kinds",
      "Applies to custom generics without a declared literal family. The published GP profile applies this list to all its custom generics.");
    genericList(group, "Datatypes that accept generics in inline node declarations", "node_head_datatypes",
      "List the datatype before the generic argument. In <title:node<string>(\"Hello\")>, that datatype is node.");
    genericList(group, "Reserved generic arguments on typed node references", "binding_node_reserved_arguments",
      "List reserved names allowed as arguments on binding-side :node. For example, node allows copy:node<node> = ~title.");
  }, "Test checks where generic arguments like <time> in symbol<time> are allowed. The datatype policy also has to allow custom datatypes.");
  formSection("datatypes", group => {
    const customRules = draft.policy.clarifierRules ?? {};
    const clarifierChoices = Object.fromEntries([
      ...BUILTIN_CLARIFIER_RULES.map(name => [name, clarifierLabels[name]]),
      ...Object.keys(customRules).map(name => [name, name])
    ]);
    customClarifierRules(group, customRules);
    for (const name of Object.keys(draft.policy.datatypeSemantics)) {
      fieldGroup(group, name, row => {
        const path = `datatype_semantics.${name}`;
        makeField(row, "Literal family", `${path}.literal_family`);
        makeField(row, "Clarifier rule", `${path}.clarifiers`, { choices: clarifierChoices, choicesOnFocus: true });
        optionalText(row, "Alias", `${path}.alias_of`, { metadata: true });
        optionalText(row, "Equivalent datatype", `${path}.equivalent_to`, { metadata: true });
        ruleButton(row, `Remove ${name} rule`, index => removeProfileEntry(draft.text, index, index.bindingsByPath.get(path)));
      });
    }
    ruleAdder(group, "Datatype name", "Add datatype rule", (index, name) => addProfileEntry(
      draft.text, index, "datatype_semantics", name, { literal_family: "StringLiteral", clarifiers: "none" }
    ), { openAddedGroup: true });
  }, "Test checks assigned clarifier rules and the declared literal families of custom datatypes. Core supplies the family for reserved datatypes. Alias and equivalent datatype are metadata.");
  formSection("shapes", group => {
    const missing = [];
    for (const [record, names] of [["collections", ["list", "tuple"]], ["containers", ["object", "node"]]]) {
      for (const name of names) {
        const path = `${record}.${name}`;
        const node = sourceIndex.fields.get(path);
        if (!node) {
          missing.push(name);
          continue;
        }
        fieldGroup(group, name, row => {
          for (const { key } of node.bindings) {
            if (Object.hasOwn(shapeLabels, key)) makeField(row, shapeLabels[key], `${path}.${key}`);
          }
          ruleButton(row, `Remove ${name} rules`, index => removeProfileEntry(draft.text, index, index.bindingsByPath.get(path)));
        }, { scope: "Metadata" });
      }
    }
    if (missing.length) ruleAdder(group, "Shape to add", "Add shape rules", (index, name) => addProfileEntry(
      draft.text, index, name === "list" || name === "tuple" ? "collections" : "containers", name, shapeDefaults[name]
    ), { choices: missing, openAddedGroup: true });
    for (const record of ["collections", "containers"]) {
      for (const [name, rule] of Object.entries(draft.policy[record])) {
        if (rule.base) renderNamedShape(group, record, name, rule);
      }
    }
    ruleAdder(group, "Datatype name", "Add named shape", (index, name, base) => {
      const collection = base === "list" || base === "tuple";
      const fields = collection ? { ...shapeDefaults[base], fixed_length: false }
        : base === "node" ? { ordered: true, heterogeneous: true, child_content: "any", unique_children: false }
          : shapeDefaults.object;
      return addProfileEntry(draft.text, index, collection ? "collections" : "containers", name, { base, ...fields });
    }, { bases: ["list", "tuple", "object", "node"], openAddedGroup: true });
  }, "Test checks named shapes when the sample uses their datatype. Enable custom datatypes in Defaults. Use Transport for named nodes.");
  formSection("support", group => {
    makeField(group, "Reference support required", "capabilities.references");
    makeField(group, "Clone support required", "capabilities.clones");
  }, "Metadata for processors. Checked features are required for software claiming support for this profile.");
  formCurrent = true;
}

function showFormSection(tab) {
  for (const button of sectionTabs) {
    const active = button === tab;
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
  }
  for (const panel of sections) panel.hidden = panel.id !== tab.getAttribute("aria-controls");
  body.scrollTop = 0;
}

function showView(view) {
  if (view === "form") renderForm();
  for (const button of views) {
    const active = button.dataset.profileEditorView === view;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  for (const panel of panels) panel.hidden = panel.dataset.profileEditorPanel !== view;
  body.scrollTop = 0;
}

function openDraft(text, file) {
  draft = { text, originalText: text, file, ...validate(text) };
  formCurrent = false;
  source.value = text;
  setNotice();
  clearResult();
  updateStatus();
  showFormSection(sectionTabs[0]);
  showView(draft.policy ? "form" : "source");
}

function confirmReplacement() {
  return !draft || draft.text === draft.originalText || window.confirm("Replace the current profile draft?");
}

async function newFromGp() {
  if (!confirmReplacement()) return;
  const request = ++revision;
  if (!draft) setNotice("Loading the GP starter…");
  try {
    if (!starterSource) {
      const response = await fetch(new URL("./gp-profile-starter.aeon", import.meta.url));
      if (!response.ok) throw new Error("The GP starter could not be loaded.");
      starterSource = await response.text();
    }
    if (request !== revision) return;
    let text = starterSource;
    for (const [path, value] of [["profile_id", "example.profile.v1"], ["profile_version", "0.1.0"], ["description", ""]]) {
      text = writeProfileField(text, indexProfileSource(text, { parse, tokenize }), path, value);
    }
    for (const path of ["containers.object.unique_keys", "containers.node.unique_attributes"]) {
      const index = indexProfileSource(text, { parse, tokenize });
      const legacy = index.bindingsByPath.get(path);
      if (legacy) text = removeProfileEntry(text, index, legacy);
    }
    openDraft(text);
  } catch (error) {
    if (request === revision) setNotice(error.message, true);
  }
}

async function openFile(file) {
  if (!file || !confirmReplacement()) return;
  const request = ++revision;
  try {
    if (file.size > MAX_PROFILE_BYTES) throw new Error("The profile exceeds 256 KiB.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (request === revision) openDraft(text, file);
  } catch (error) {
    if (request === revision) setNotice(`Could not open ${file.name}. ${error.message}`, true);
  }
}

function testProfile(policy, text) {
  const profile = createProfile(policy);
  const mode = profile.coreDefaults.mode ?? "sample or Core default";
  const datatypePolicy = profile.coreDefaults.datatypePolicy ?? "Core default";
  const { aes, meta } = compile(text, { target: "legacy", profile });
  const errors = meta?.errors ?? [];
  const warnings = meta?.warnings ?? [];
  const outcome = errors.length ? "Rejected" : `Accepted · ${aes.length} assignment events`;
  const lines = [`${profile.id} · v${profile.version}`, `Mode: ${mode} · Datatypes: ${datatypePolicy}`, outcome];
  for (const diagnostic of [...errors, ...warnings]) {
    const start = diagnostic.span?.start;
    const location = start ? `line ${start.line}, column ${start.column}` : diagnostic.path;
    lines.push(`${diagnostic.level}${location ? ` (${location})` : ""} · ${diagnostic.code ? `${diagnostic.code}: ` : ""}${diagnostic.message}`);
  }
  return lines.join("\n");
}

function runSample() {
  if (!draft?.policy) return;
  result.hidden = false;
  if (encoder.encode(sample.value).length > MAX_PROFILE_BYTES) {
    result.textContent = "The sample exceeds 256 KiB.";
    return;
  }
  try {
    result.textContent = testProfile(draft.policy, sample.value);
  } catch (error) {
    result.textContent = `Could not run the sample. ${error.message}`;
  }
}

function downloadSource() {
  if (!draft) return;
  const original = draft.file && draft.text === draft.originalText;
  const profileId = draft.policy?.id.replace(/[^a-zA-Z0-9._-]/g, "_") ?? "profile-draft";
  // Use the same inert media type for authored text and original file bytes.
  const blob = new Blob([original ? draft.file : draft.text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = original && /\.aeon$/i.test(draft.file.name) ? draft.file.name : `${profileId}.aeon`;
  dialog.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.querySelector("[data-profile-editor-open]").addEventListener("click", () => {
  dialog.showModal();
  if (!draft) void newFromGp();
});
get("close").addEventListener("click", () => dialog.close());
get("new").addEventListener("click", newFromGp);
get("import").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  void openFile(file);
});
for (const button of views) button.addEventListener("click", () => showView(button.dataset.profileEditorView));
for (const tab of sectionTabs) tab.addEventListener("click", () => showFormSection(tab));
sectionTabList.addEventListener("keydown", event => {
  const current = sectionTabs.indexOf(event.target);
  if (current < 0) return;
  let next;
  switch (event.key) {
    case "ArrowLeft": next = (current - 1 + sectionTabs.length) % sectionTabs.length; break;
    case "ArrowRight": next = (current + 1) % sectionTabs.length; break;
    case "Home": next = 0; break;
    case "End": next = sectionTabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  showFormSection(sectionTabs[next]);
  sectionTabs[next].focus();
});
source.addEventListener("input", () => {
  draft ??= { originalText: "" };
  syncSource(source.value, false);
});
sample.addEventListener("input", clearResult);
get("use-sample").addEventListener("click", () => {
  sample.value = document.querySelector("[data-playground-source]").value;
  clearResult();
  sample.focus();
});
run.addEventListener("click", runSample);
download.addEventListener("click", downloadSource);
saveDraft.addEventListener("click", downloadSource);
