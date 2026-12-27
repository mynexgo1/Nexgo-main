
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useAppState } from "@/lib/AppStateContext";
import { askConfirm } from "@/lib/dialog";

const maxCouriers = 6; // most couriers one rule can hold

// "XpressBees" and "Xpressbees" are the same courier.
const courierKey = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

// What the page shows <-> what the API stores.
const labels = {
    weightOp: { up_to: "Up to", above: "Above", equal: "Equal to" },
    zone: { delhi_ncr: "Delhi NCR", mumbai: "Mumbai", bangalore: "Bangalore", pan_india: "Pan India", metro: "Metro Cities", tier2: "Tier 2 Cities" },
    payment: { any: "COD & Prepaid", cod: "COD", prepaid: "Prepaid" },
    valueOp: { above: "Above", below: "Below", equal: "Equal to" },
    strategy: { cost: "Lowest Shipping Cost", speed: "Fastest Delivery", performance: "Best NDR/RTO Performance", manual: "Manual Priority" },
    priority: { high: "High", medium: "Medium", low: "Low" },
};
const codeOf = (field, label) => Object.keys(labels[field]).find((code) => labels[field][code] === label);

function fromApi(rule) {
    const view = {
        id: rule.id,
        name: rule.name,
        weight: String(rule.weightG / 1000),
        weightOperator: labels.weightOp[rule.weightOp],
        zone: labels.zone[rule.zone] || rule.zone, // a state is stored under its own name
        payment: labels.payment[rule.payment],
        orderValue: String(rule.valuePaise / 100),
        orderValueOperator: labels.valueOp[rule.valueOp],
        couriers: rule.couriers,
        strategy: labels.strategy[rule.strategy],
        status: rule.active ? "Active" : "Inactive",
        priority: labels.priority[rule.priority],
    };
    return { ...view, conditions: buildConditions(view) };
}

function toApi(form) {
    return {
        name: form.name.trim(),
        weightOp: codeOf("weightOp", form.weightOperator),
        weightG: Math.round(Number(form.weight) * 1000),
        zone: codeOf("zone", form.zone) || form.zone,
        payment: codeOf("payment", form.payment),
        valueOp: codeOf("valueOp", form.orderValueOperator),
        valuePaise: Math.round(Number(form.orderValue) * 100),
        couriers: form.couriers,
        strategy: codeOf("strategy", form.strategy),
        priority: codeOf("priority", form.priority),
        active: form.status === true || form.status === "Active",
    };
}

const iconPaths = {
    route: "M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 17h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7",
    list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
    check: "M5 12.5l4.5 4.5L19 7.5",
    pause: "M9 6v12M15 6v12",
    bolt: "M13 3L5 14h6l-1 7 8-11h-6l1-7z",
    search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4",
    plus: "M12 5v14M5 12h14",
    weight: "M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM7 8h10l3 12H4L7 8z",
    pin: "M12 21s7-6 7-11a7 7 0 1 0-14 0c0 5 7 11 7 11zM12 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
    card: "M3 6h18v12H3zM3 10h18",
    rupee: "M7 4h10M7 8h10M7 12h3a4 4 0 0 0 0-8M7 12l7 8",
    flag: "M5 21V4M5 4h12l-2 4 2 4H5",
    up: "M12 19V5M6 11l6-6 6 6",
    down: "M12 5v14M6 13l6 6 6-6",
    close: "M6 6l12 12M18 6L6 18",
    edit: "M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4",
    copy: "M9 9h11v11H9zM5 15H4V4h11v1",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
    flask: "M10 3v6L4.5 19a1.4 1.4 0 0 0 1.3 2h12.4a1.4 1.4 0 0 0 1.3-2L14 9V3M8 3h8M7 15h10",
};

function Icon({ name, size = 16 }) {
    return (
        <svg
            aria-hidden="true"
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ flex: "none", display: "block" }}
        >
            <path d={iconPaths[name]} />
        </svg>
    );
}

const emptyForm = {
    name: "",
    weight: "2",
    weightOperator: "Up to",
    zone: "Delhi NCR",
    payment: "COD & Prepaid",
    orderValue: "500",
    orderValueOperator: "Above",
    couriers: [],
    strategy: "Lowest Shipping Cost",
    status: true,
    priority: "Medium",
};

const strategyHints = {
    "Lowest Shipping Cost": "Cheapest courier goes first",
    "Fastest Delivery": "Shortest delivery time goes first",
    "Best NDR/RTO Performance": "Best NDR and RTO record goes first",
    "Manual Priority": "Uses the courier order you set",
};

const strategies = [
    "Lowest Shipping Cost",
    "Fastest Delivery",
    "Best NDR/RTO Performance",
    "Manual Priority",
];

function displayStrategy(strategy) {
    if (strategy === "Lowest Shipping Cost") return "Lowest Cost";
    if (strategy === "Best NDR/RTO Performance") return "Best Performance";
    return strategy;
}

function buildConditions(form) {
    const weightSymbol =
        form.weightOperator === "Above"
            ? ">"
            : form.weightOperator === "Equal to"
                ? "="
                : "≤";

    const valueSymbol =
        form.orderValueOperator === "Above"
            ? ">"
            : form.orderValueOperator === "Below"
                ? "<"
                : "=";

    const parts = [
        `${weightSymbol} ${form.weight}kg`,
        form.zone,
        form.payment === "COD & Prepaid" ? null : form.payment,
    ];

    if (Number(form.orderValue) > 0 || form.orderValueOperator !== "Above") {
        parts.push(`${valueSymbol} ₹${form.orderValue}`);
    }

    return parts.filter(Boolean).join(", ");
}

export default function CourierRulesPage() {
    const { showToast } = useAppState();
    const [rules, setRules] = useState([]);
    const [courierOptions, setCourierOptions] = useState([]); // couriers enabled for this seller
    const [states, setStates] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const [busy, setBusy] = useState(false);
    const [search, setSearch] = useState("");
    const [courierFilter, setCourierFilter] = useState("All Couriers");
    const [statusFilter, setStatusFilter] = useState("All Status");
    const [priorityFilter, setPriorityFilter] = useState("All Priorities");
    const [page, setPage] = useState(1);
    const [showForm, setShowForm] = useState(true);
    const [editingId, setEditingId] = useState(null);
    const [autoSelection, setAutoSelection] = useState(true);
    const [showTest, setShowTest] = useState(false);
    const [form, setForm] = useState({ ...emptyForm });
    const [message, setMessage] = useState("");
    const formCard = useRef(null);

    const [testInput, setTestInput] = useState({
        weight: "1.5",
        pincode: "",
        payment: "COD",
        orderValue: "1000",
    });
    const [testResult, setTestResult] = useState(null);
    const [testError, setTestError] = useState("");

    const load = useCallback(async () => {
        try {
            const data = await apiFetch("/v1/courier-rules");
            setRules(data.items.map(fromApi));
            setAutoSelection(data.autoSelection);
            setCourierOptions(data.couriers);
            setStates(data.states || []);
            // The open "new rule" form starts with the seller's first three couriers.
            setForm((previous) => (previous.couriers.length || previous.name ? previous : { ...previous, couriers: data.couriers.slice(0, 3) }));
            setLoadError("");
        } catch (error) {
            setLoadError(error.message || "Your rules could not be loaded.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const first = setTimeout(load, 0);
        return () => clearTimeout(first);
    }, [load]);

    // Couriers for the lists: the enabled ones plus any a saved rule still names.
    const allCouriers = useMemo(() => {
        const names = new Map(courierOptions.map((name) => [courierKey(name), name]));
        for (const name of [...rules.flatMap((rule) => rule.couriers), ...form.couriers]) {
            if (!names.has(courierKey(name))) names.set(courierKey(name), name);
        }
        return [...names.values()];
    }, [courierOptions, rules, form.couriers]);

    // One change at a time: sends it, then shows what the server stored, in the order booking checks the rules.
    async function change(request, done) {
        if (busy) return false;
        setBusy(true);
        try {
            await request();
            await load();
            setTestResult(null);
            if (done) showToast(done);
            return true;
        } catch (error) {
            showToast(error.message || "The change could not be saved. Please try again.", "error");
            return false;
        } finally {
            setBusy(false);
        }
    }

    const activeCount = rules.filter((rule) => rule.status === "Active").length;
    const inactiveCount = rules.length - activeCount;

    const filteredRules = useMemo(() => {
        const query = search.trim().toLowerCase();

        return rules.filter((rule) => {
            const matchesSearch =
                rule.name.toLowerCase().includes(query) ||
                rule.conditions.toLowerCase().includes(query);

            const matchesCourier =
                courierFilter === "All Couriers" ||
                rule.couriers.some((name) => courierKey(name) === courierKey(courierFilter));

            const matchesStatus =
                statusFilter === "All Status" || rule.status === statusFilter;

            const matchesPriority =
                priorityFilter === "All Priorities" ||
                rule.priority === priorityFilter;

            return (
                matchesSearch &&
                matchesCourier &&
                matchesStatus &&
                matchesPriority
            );
        });
    }, [rules, search, courierFilter, statusFilter, priorityFilter]);

    const pageSize = 4;
    const totalPages = Math.max(1, Math.ceil(filteredRules.length / pageSize));
    const currentPage = Math.min(page, totalPages);

    const visibleRules = filteredRules.slice(
        (currentPage - 1) * pageSize,
        currentPage * pageSize
    );

    function updateForm(key, value) {
        setForm((previous) => ({ ...previous, [key]: value }));
        setMessage("");
    }

    function revealForm() {
        requestAnimationFrame(() => {
            const card = formCard.current;
            if (!card) return;
            const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            const top = card.getBoundingClientRect().top;
            const inView = top >= 68 && top < window.innerHeight * 0.6;
            if (!inView) card.scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" });
            card.querySelector("input")?.focus({ preventScroll: true });
        });
    }

    function openNewRule() {
        setEditingId(null);
        setForm({ ...emptyForm, couriers: courierOptions.slice(0, 3) });
        setMessage("");
        setShowForm(true);
        revealForm();
    }

    function closeForm() {
        setShowForm(false);
        setEditingId(null);
        setForm({ ...emptyForm, couriers: courierOptions.slice(0, 3) });
        setMessage("");
    }

    function toggleCourier(courier) {
        setForm((previous) => ({
            ...previous,
            couriers: previous.couriers.includes(courier)
                ? previous.couriers.filter((item) => item !== courier)
                : [...previous.couriers, courier].slice(0, maxCouriers),
        }));
    }

    function changeCourier(index, nextCourier) {
        setForm((previous) => {
            const next = [...previous.couriers];

            if (next.some((courier, i) => i !== index && courier === nextCourier)) {
                return previous;
            }

            next[index] = nextCourier;
            return { ...previous, couriers: next };
        });
    }

    function moveCourier(index, direction) {
        setForm((previous) => {
            const next = [...previous.couriers];
            const target = index + direction;

            if (target < 0 || target >= next.length) return previous;

            [next[index], next[target]] = [next[target], next[index]];
            return { ...previous, couriers: next };
        });
    }

    async function saveRule() {
        if (!form.name.trim()) {
            setMessage("Please enter a rule name.");
            return;
        }

        if (!form.couriers.length) {
            setMessage("Please select at least one courier.");
            return;
        }

        if (!Number(form.weight) || Number(form.weight) <= 0) {
            setMessage("Please enter a valid shipment weight.");
            return;
        }

        if (Number(form.orderValue) < 0) {
            setMessage("Order value cannot be negative.");
            return;
        }

        if (form.orderValueOperator === "Below" && !(Number(form.orderValue) > 0)) {
            setMessage("Enter an order value above ₹0.");
            return;
        }

        if (busy) return;
        setBusy(true);
        try {
            await apiFetch(editingId ? `/v1/courier-rules/${editingId}` : "/v1/courier-rules", {
                method: editingId ? "PUT" : "POST",
                body: toApi(form),
            });
        } catch (error) {
            setMessage(error.message || "The rule could not be saved. Please try again.");
            setBusy(false);
            return;
        }
        await load();
        setBusy(false);
        setTestResult(null);
        showToast(editingId ? "Rule updated" : "Rule saved");
        closeForm();
        setPage(1);
    }

    function editRule(rule) {
        setEditingId(rule.id);

        setForm({
            name: rule.name,
            weight: rule.weight,
            weightOperator: rule.weightOperator,
            zone: rule.zone,
            payment: rule.payment,
            orderValue: rule.orderValue,
            orderValueOperator: rule.orderValueOperator,
            couriers: [...rule.couriers],
            strategy: rule.strategy,
            status: rule.status === "Active",
            priority: rule.priority,
        });

        setMessage("");
        setShowForm(true);
        revealForm();
    }

    function duplicateRule(rule) {
        const name = `${rule.name.slice(0, 73)} (Copy)`;
        change(() => apiFetch("/v1/courier-rules", { method: "POST", body: { ...toApi(rule), name } }), "Rule copied");
    }

    function toggleStatus(rule) {
        const active = rule.status !== "Active";
        change(() => apiFetch(`/v1/courier-rules/${rule.id}`, { method: "PUT", body: { active } }), active ? "Rule turned on" : "Rule turned off");
    }

    function toggleAutoSelection() {
        const enabled = !autoSelection;
        change(
            () => apiFetch("/v1/courier-rules/auto-selection", { method: "PUT", body: { enabled } }),
            enabled ? "Auto selection is on" : "Auto selection is off. Your rules are kept but not used."
        );
    }

    async function deleteRule(id) {
        const confirmed = await askConfirm({
            title: "Delete this rule?",
            message: rules.find((rule) => rule.id === id)?.name,
            confirmLabel: "Delete rule",
            danger: true,
        });
        if (!confirmed) return;

        const deleted = await change(() => apiFetch(`/v1/courier-rules/${id}`, { method: "DELETE" }), "Rule deleted");
        if (deleted && editingId === id) closeForm();
    }

    function resetFilters() {
        setSearch("");
        setCourierFilter("All Couriers");
        setStatusFilter("All Status");
        setPriorityFilter("All Priorities");
        setPage(1);
    }

    async function testRules() {
        setTestError("");
        setTestResult(null);
        if (!(Number(testInput.weight) > 0)) return setTestError("Enter the shipment weight.");
        if (!/^\d{6}$/.test(testInput.pincode)) return setTestError("Enter a 6-digit delivery pincode.");
        if (!(Number(testInput.orderValue) >= 0)) return setTestError("Enter the order value.");
        setBusy(true);
        // Looks the pincode up first, so one that is new to the directory gets its city and state.
        await apiFetch(`/v1/locations/pincode/${testInput.pincode}`).catch(() => null);
        try {
            setTestResult(
                await apiFetch("/v1/courier-rules/test", {
                    method: "POST",
                    body: {
                        weightG: Math.round(Number(testInput.weight) * 1000),
                        destinationPincode: testInput.pincode,
                        paymentMode: testInput.payment === "COD" ? "cod" : "prepaid",
                        orderValuePaise: Math.round(Number(testInput.orderValue) * 100),
                    },
                })
            );
        } catch (error) {
            setTestError(error.message || "The test could not run. Please try again.");
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="courier-rules-page">
            <div className="main">
                <div className="content">
                    <div className="page-heading">
                        <div className="heading-left">
                            <div className="heading-icon"><Icon name="route" size={28} /></div>
                            <div>
                                <h1>Courier Selection - Courier Rules</h1>
                                <p>Set rules to choose the best courier for every shipment</p>
                            </div>
                        </div>

                        <button className="primary-btn add-btn" onClick={openNewRule}>
                            <Icon name="plus" /> Add New Rule
                        </button>
                    </div>

                    <section className="stats-grid">
                        <div className="stat-card">
                            <div className="stat-icon blue"><Icon name="list" size={22} /></div>
                            <div className="stat-copy">
                                <span>Total Rules</span>
                                <strong>{rules.length}</strong>
                            </div>
                        </div>

                        <div className="stat-card">
                            <div className="stat-icon green"><Icon name="check" size={22} /></div>
                            <div className="stat-copy">
                                <span>Active Rules</span>
                                <strong>{activeCount}</strong>
                            </div>
                        </div>

                        <div className="stat-card">
                            <div className="stat-icon gray"><Icon name="pause" size={22} /></div>
                            <div className="stat-copy">
                                <span>Inactive Rules</span>
                                <strong>{inactiveCount}</strong>
                            </div>
                        </div>

                        <div className="stat-card">
                            <div className="stat-icon orange"><Icon name="bolt" size={22} /></div>
                            <div className="stat-copy">
                                <span>Auto Selection</span>
                                <strong className={autoSelection ? "enabled" : "disabled"}>
                                    {autoSelection ? "Enabled" : "Disabled"}
                                </strong>
                            </div>

                            <button
                                className={`switch ${autoSelection ? "on" : ""}`}
                                disabled={busy || loading || !!loadError}
                                onClick={toggleAutoSelection}
                                aria-label="Toggle auto selection"
                                aria-pressed={autoSelection}
                            >
                                <span />
                            </button>
                        </div>
                    </section>

                    <section className="filters">
                        <div className="search-box">
                            <Icon name="search" size={18} />
                            <input
                                aria-label="Search rules"
                                placeholder="Search rules..."
                                value={search}
                                onChange={(event) => {
                                    setSearch(event.target.value);
                                    setPage(1);
                                }}
                            />
                        </div>

                        <select
                            aria-label="Filter by courier"
                            value={courierFilter}
                            onChange={(event) => {
                                setCourierFilter(event.target.value);
                                setPage(1);
                            }}
                        >
                            <option>All Couriers</option>
                            {allCouriers.map((courier) => (
                                <option key={courier}>{courier}</option>
                            ))}
                        </select>

                        <select
                            aria-label="Filter by status"
                            value={statusFilter}
                            onChange={(event) => {
                                setStatusFilter(event.target.value);
                                setPage(1);
                            }}
                        >
                            <option>All Status</option>
                            <option>Active</option>
                            <option>Inactive</option>
                        </select>

                        <select
                            aria-label="Filter by priority"
                            value={priorityFilter}
                            onChange={(event) => {
                                setPriorityFilter(event.target.value);
                                setPage(1);
                            }}
                        >
                            <option>All Priorities</option>
                            <option>High</option>
                            <option>Medium</option>
                            <option>Low</option>
                        </select>

                        <button className="reset-btn" onClick={resetFilters}>
                            Reset
                        </button>
                    </section>

                    {showForm && (
                        <section className="form-card" ref={formCard} aria-label={editingId ? "Edit rule" : "Create new rule"}>
                            <div className="form-heading">
                                <span className="plus-icon"><Icon name={editingId ? "edit" : "plus"} /></span>
                                <h2>{editingId ? "Edit Rule" : "Create New Rule"}</h2>
                                <span className="form-heading-note">
                                    Configure conditions and courier priority
                                </span>
                            </div>

                            <div className="form-body">
                                <div className="form-column conditions">
                                    <label className="field-label">
                                        Rule Name <b>*</b>
                                    </label>

                                    <input
                                        aria-label="Rule name"
                                        aria-invalid={message.includes("rule name")}
                                        maxLength={80}
                                        className="text-input"
                                        placeholder="Enter rule name"
                                        value={form.name}
                                        onChange={(event) => updateForm("name", event.target.value)}
                                    />

                                    <h3>Conditions</h3>

                                    <div className="condition-row">
                                        <span className="condition-icon"><Icon name="weight" /></span>
                                        <span className="condition-label">Weight</span>
                                        <select
                                            aria-label="Weight condition"
                                            value={form.weightOperator}
                                            onChange={(event) =>
                                                updateForm("weightOperator", event.target.value)
                                            }
                                        >
                                            <option>Up to</option>
                                            <option>Above</option>
                                            <option>Equal to</option>
                                        </select>
                                        <input
                                            aria-label="Weight in kg"
                                            type="number"
                                            min="0.1"
                                            step="0.1"
                                            value={form.weight}
                                            onChange={(event) =>
                                                updateForm("weight", event.target.value)
                                            }
                                        />
                                        <span className="unit">kg</span>
                                    </div>

                                    <div className="condition-row">
                                        <span className="condition-icon"><Icon name="pin" /></span>
                                        <span className="condition-label">Destination Zone</span>
                                        <select
                                            aria-label="Destination zone"
                                            className="wide-select"
                                            value={form.zone}
                                            onChange={(event) => updateForm("zone", event.target.value)}
                                        >
                                            <optgroup label="Areas">
                                                {Object.values(labels.zone).map((zone) => <option key={zone}>{zone}</option>)}
                                            </optgroup>
                                            <optgroup label="States and union territories">
                                                {states.map((state) => <option key={state}>{state}</option>)}
                                            </optgroup>
                                        </select>
                                    </div>

                                    <div className="condition-row">
                                        <span className="condition-icon"><Icon name="card" /></span>
                                        <span className="condition-label">Payment Mode</span>
                                        <select
                                            aria-label="Payment mode"
                                            className="wide-select"
                                            value={form.payment}
                                            onChange={(event) =>
                                                updateForm("payment", event.target.value)
                                            }
                                        >
                                            <option>COD & Prepaid</option>
                                            <option>COD</option>
                                            <option>Prepaid</option>
                                        </select>
                                    </div>

                                    <div className="condition-row">
                                        <span className="condition-icon"><Icon name="rupee" /></span>
                                        <span className="condition-label">Order Value</span>
                                        <select
                                            aria-label="Order value condition"
                                            value={form.orderValueOperator}
                                            onChange={(event) =>
                                                updateForm("orderValueOperator", event.target.value)
                                            }
                                        >
                                            <option>Above</option>
                                            <option>Below</option>
                                            <option>Equal to</option>
                                        </select>
                                        <input
                                            aria-label="Order value in rupees"
                                            type="number"
                                            min="0"
                                            value={form.orderValue}
                                            onChange={(event) =>
                                                updateForm("orderValue", event.target.value)
                                            }
                                        />
                                        <span className="unit">₹</span>
                                    </div>

                                    <div className="condition-row priority-row">
                                        <span className="condition-icon"><Icon name="flag" /></span>
                                        <span className="condition-label">Rule Priority</span>
                                        <select
                                            aria-label="Rule priority"
                                            className="wide-select"
                                            value={form.priority}
                                            onChange={(event) =>
                                                updateForm("priority", event.target.value)
                                            }
                                        >
                                            <option>High</option>
                                            <option>Medium</option>
                                            <option>Low</option>
                                        </select>
                                    </div>
                                </div>

                                <div className="form-column courier-column">
                                    <label className="field-label">
                                        Select Couriers (in Priority Order) <b>*</b>
                                    </label>

                                    <p className="column-description">
                                        The next courier is used as fallback if the previous one is
                                        unavailable.
                                    </p>

                                    {form.couriers.map((courier, index) => (
                                        <div className="courier-select-row" key={courier}>
                                            <span className="rank">{index + 1}</span>

                                            <select
                                                aria-label={`Courier ${index + 1}`}
                                                value={courier}
                                                onChange={(event) =>
                                                    changeCourier(index, event.target.value)
                                                }
                                            >
                                                {allCouriers.map((option) => (
                                                    <option
                                                        key={option}
                                                        value={option}
                                                        disabled={
                                                            form.couriers.includes(option) &&
                                                            option !== courier
                                                        }
                                                    >
                                                        {option}
                                                    </option>
                                                ))}
                                            </select>

                                            <div className="courier-row-actions">
                                                <button
                                                    type="button"
                                                    title="Move up"
                                                    aria-label={`Move ${courier} up`}
                                                    disabled={index === 0}
                                                    onClick={() => moveCourier(index, -1)}
                                                ><Icon name="up" /></button>
                                                <button
                                                    type="button"
                                                    title="Move down"
                                                    aria-label={`Move ${courier} down`}
                                                    disabled={index === form.couriers.length - 1}
                                                    onClick={() => moveCourier(index, 1)}
                                                ><Icon name="down" /></button>
                                                <button
                                                    type="button"
                                                    className="remove-courier"
                                                    title="Remove courier"
                                                    aria-label={`Remove ${courier}`}
                                                    onClick={() => toggleCourier(courier)}
                                                ><Icon name="close" /></button>
                                            </div>
                                        </div>
                                    ))}

                                    <select
                                        className="add-courier"
                                        aria-label="Add fallback courier"
                                        disabled={form.couriers.length >= maxCouriers}
                                        value=""
                                        onChange={(event) => {
                                            if (event.target.value) toggleCourier(event.target.value);
                                        }}
                                    >
                                        <option value="">
                                            {form.couriers.length >= maxCouriers
                                                ? `Maximum ${maxCouriers} couriers added`
                                                : `＋ Add Fallback Courier (${form.couriers.length} of ${maxCouriers})`}
                                        </option>
                                        {courierOptions
                                            .filter((courier) => !form.couriers.includes(courier))
                                            .map((courier) => (
                                                <option key={courier} value={courier}>
                                                    {courier}
                                                </option>
                                            ))}
                                    </select>

                                    {form.couriers.length === 0 && (
                                        <p className="inline-warning">
                                            {!loading && !courierOptions.length
                                                ? "No courier is enabled for your account yet. Please contact support."
                                                : "Select at least one courier."}
                                        </p>
                                    )}
                                </div>

                                <div className="form-column strategy-column">
                                    <label className="field-label">Rule Strategy</label>

                                    <div className="strategy-options">
                                        {strategies.map((strategy) => (
                                            <label
                                                className={`radio-option ${form.strategy === strategy ? "selected" : ""}`}
                                                key={strategy}
                                            >
                                                <input
                                                    type="radio"
                                                    name="strategy"
                                                    checked={form.strategy === strategy}
                                                    onChange={() => updateForm("strategy", strategy)}
                                                />
                                                <span>
                                                    <strong>{strategy}</strong>
                                                    <small>{strategyHints[strategy]}</small>
                                                </span>
                                            </label>
                                        ))}
                                    </div>

                                    <div className="status-section">
                                        <label className="field-label">Status</label>

                                        <label className="status-toggle">
                                            <input
                                                type="checkbox"
                                                checked={form.status}
                                                onChange={(event) =>
                                                    updateForm("status", event.target.checked)
                                                }
                                            />
                                            <span className="toggle-track" />
                                            <span>{form.status ? "Active" : "Inactive"}</span>
                                        </label>
                                    </div>
                                </div>
                            </div>
                            <div className="form-footer">
                                {message ? (
                                    <p className="form-error" role="alert">{message}</p>
                                ) : (
                                    <p className="form-summary">
                                        <strong>{buildConditions(form)}</strong>
                                        <span>
                                            {form.couriers.join(" › ") || "No courier selected"} · {displayStrategy(form.strategy)}
                                        </span>
                                    </p>
                                )}
                                <div className="form-actions">
                                    <button className="secondary-btn" onClick={closeForm}>
                                            Cancel
                                        </button>
                                        <button className="primary-btn" onClick={saveRule} disabled={busy || loading}>
                                            {editingId ? "Update Rule" : "Save Rule"}
                                        </button>
                                </div>
                            </div>
                        </section>
                    )}

                    <section className="table-card">
                        <div className="table-heading">
                            <div>
                                <h2>Existing Rules</h2>
                                <p>Manage your courier allocation rules and priorities</p>
                            </div>

                            <button
                                className={`test-btn ${showTest ? "test-btn-active" : ""}`}
                                onClick={() => {
                                    setShowTest((value) => !value);
                                    setTestResult(null);
                                }}
                            >
                                <Icon name="flask" /> <span>Test Rule</span>
                            </button>
                        </div>

                        {showTest && (
                            <div className="test-panel">
                                <div className="test-panel-heading">
                                    <div>
                                        <strong>Rule Testing Simulator</strong>
                                        <p>
                                            See which rule a shipment from your main warehouse would use and
                                            which couriers would be tried. Nothing is booked.
                                        </p>
                                    </div>
                                    <span className="simulation-tag">Simulation only</span>
                                </div>

                                <div className="test-fields">
                                    <label>
                                        Shipment Weight (kg)
                                        <input
                                            type="number"
                                            min="0.1"
                                            step="0.1"
                                            value={testInput.weight}
                                            onChange={(event) =>
                                                setTestInput((previous) => ({
                                                    ...previous,
                                                    weight: event.target.value,
                                                }))
                                            }
                                        />
                                    </label>

                                    <label>
                                        Delivery Pincode
                                        <input
                                            inputMode="numeric"
                                            maxLength={6}
                                            placeholder="110001"
                                            value={testInput.pincode}
                                            onChange={(event) =>
                                                setTestInput((previous) => ({
                                                    ...previous,
                                                    pincode: event.target.value.replace(/\D/g, ""),
                                                }))
                                            }
                                        />
                                    </label>

                                    <label>
                                        Payment Mode
                                        <select
                                            value={testInput.payment}
                                            onChange={(event) =>
                                                setTestInput((previous) => ({
                                                    ...previous,
                                                    payment: event.target.value,
                                                }))
                                            }
                                        >
                                            <option>COD</option>
                                            <option>Prepaid</option>
                                        </select>
                                    </label>

                                    <label>
                                        Order Value (₹)
                                        <input
                                            type="number"
                                            min="0"
                                            value={testInput.orderValue}
                                            onChange={(event) =>
                                                setTestInput((previous) => ({
                                                    ...previous,
                                                    orderValue: event.target.value,
                                                }))
                                            }
                                        />
                                    </label>
                                    <button className="primary-btn" onClick={testRules} disabled={busy}>
                                        Run Simulation
                                    </button>
                                </div>

                                {testError && <p className="form-error" role="alert">{testError}</p>}
                                {testResult && (
                                    <div className="test-results">
                                        <strong>
                                            {testResult.rule
                                                ? `Rule used: ${testResult.rule.name}`
                                                : "No active rule fits this shipment"}
                                        </strong>
                                        <p>
                                            {testResult.destination
                                                ? `Delivery to ${testResult.destination.city}, ${testResult.destination.state}. `
                                                : "This pincode was not found, so rules for a state could not be checked. "}
                                            {!testResult.autoSelection && "Auto Selection is off, so booking does not use your rules right now. "}
                                            {!testResult.rule
                                                ? "Your usual courier order would be used."
                                                : testResult.couriers.length
                                                    ? `${displayStrategy(labels.strategy[testResult.rule.strategy])}. Couriers are tried in this order, then your other enabled couriers:`
                                                    : "None of its couriers can take this shipment, so your usual courier order would be used."}
                                        </p>
                                        <div className="test-result-list">
                                            {testResult.couriers.map((option, index) => (
                                                <div className="test-result-row" key={`${option.courier}-${option.service}-${index}`}>
                                                    <div>
                                                        <strong>{index + 1}. {option.courier}</strong>
                                                        <span>{option.service}</span>
                                                    </div>
                                                    <div className="test-result-couriers">
                                                        ₹{option.totalWithGst.toFixed(2)} incl. GST · {option.minDays === option.maxDays ? option.minDays : `${option.minDays}-${option.maxDays}`} days
                                                    </div>
                                                </div>
                                            ))}
                                            {testResult.skipped.map((option) => (
                                                <div className="test-result-row skipped" key={option.courier}>
                                                    <div>
                                                        <strong>{option.courier}</strong>
                                                        <span>Skipped: {option.reason}</span>
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        <div className="table-scroll">
                            <table>
                                <colgroup>
                                    {[4, 17, 17, 25, 12, 8, 8.5].map((width, index) => (
                                        <col key={index} style={{ width: `${width}%` }} />
                                    ))}
                                    <col />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th>#</th>
                                        <th>Rule Name</th>
                                        <th>Conditions</th>
                                        <th>Couriers (Priority)</th>
                                        <th>Strategy</th>
                                        <th>Priority</th>
                                        <th>Status</th>
                                        <th>Actions</th>
                                    </tr>
                                </thead>

                                <tbody>
                                    {visibleRules.map((rule, index) => (
                                        <tr key={rule.id}>
                                            <td className="row-number">{(currentPage - 1) * pageSize + index + 1}</td>

                                            <td className="rule-name">{rule.name}</td>

                                            <td data-label="Conditions" className="conditions-cell">{rule.conditions}</td>

                                            <td data-label="Couriers (Priority)">
                                                <div className="courier-list">
                                                    {rule.couriers.map((courier, courierIndex) => (
                                                        <span
                                                            key={courier}
                                                            className="courier-name"
                                                        >
                                                            {courier}
                                                            {courierIndex < rule.couriers.length - 1 && (
                                                                <span className="courier-separator">›</span>
                                                            )}
                                                        </span>
                                                    ))}
                                                </div>
                                            </td>

                                            <td data-label="Strategy">{displayStrategy(rule.strategy)}</td>

                                            <td data-label="Priority">
                                                <span
                                                    className={`priority-badge ${rule.priority.toLowerCase()}`}
                                                >
                                                    {rule.priority}
                                                </span>
                                            </td>

                                            <td data-label="Status">
                                                <button
                                                    title={rule.status === "Active" ? "Turn off" : "Turn on"}
                                                    aria-label={`${rule.name}: ${rule.status}. Click to change`}
                                                    className={`status-badge ${rule.status === "Active" ? "active" : "inactive"
                                                        }`}
                                                    disabled={busy}
                                                    onClick={() => toggleStatus(rule)}
                                                >
                                                    {rule.status}
                                                </button>
                                            </td>

                                            <td data-label="Actions">
                                                <div className="actions">
                                                    <button
                                                        title="Edit"
                                                        aria-label={`Edit ${rule.name}`}
                                                        onClick={() => editRule(rule)}
                                                    ><Icon name="edit" /></button>
                                                    <button
                                                        title="Duplicate"
                                                        aria-label={`Duplicate ${rule.name}`}
                                                        onClick={() => duplicateRule(rule)}
                                                    ><Icon name="copy" /></button>
                                                    <button
                                                        className="delete-action"
                                                        title="Delete"
                                                        aria-label={`Delete ${rule.name}`}
                                                        onClick={() => deleteRule(rule.id)}
                                                    ><Icon name="trash" /></button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))}

                                    {visibleRules.length === 0 && (
                                        <tr>
                                            <td colSpan="8" className="empty-state">
                                                <span><Icon name={rules.length ? "search" : "route"} size={28} /></span>
                                                {loading ? (
                                                    <strong>Loading your rules...</strong>
                                                ) : loadError ? (
                                                    <>
                                                        <strong>Your rules could not be loaded</strong>
                                                        <p>{loadError}</p>
                                                        <button onClick={load}>Try Again</button>
                                                    </>
                                                ) : rules.length ? (
                                                    <>
                                                        <strong>No courier rules found</strong>
                                                        <p>Try changing your search or filters.</p>
                                                        <button onClick={resetFilters}>Clear Filters</button>
                                                    </>
                                                ) : (
                                                    <>
                                                        <strong>No rules yet</strong>
                                                        <p>Until you add one, automatic booking uses your usual courier order.</p>
                                                        <button onClick={openNewRule}>Add New Rule</button>
                                                    </>
                                                )}
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>

                        <div className="table-footer">
                            <span>
                                Showing{" "}
                                {filteredRules.length === 0
                                    ? 0
                                    : (currentPage - 1) * pageSize + 1}
                                {" - "}
                                {Math.min(currentPage * pageSize, filteredRules.length)}
                                {" of "}
                                {filteredRules.length} rules
                            </span>

                            <div className="pagination">
                                <button
                                    disabled={currentPage === 1}
                                    onClick={() => setPage(currentPage - 1)}
                                    aria-label="Previous page"
                                >
                                    ‹
                                </button>

                                {Array.from({ length: totalPages }, (_, index) => (
                                    <button
                                        key={index}
                                        className={
                                            currentPage === index + 1 ? "current-page" : ""
                                        }
                                        onClick={() => setPage(index + 1)}
                                    >
                                        {index + 1}
                                    </button>
                                ))}

                                <button
                                    disabled={currentPage === totalPages}
                                    onClick={() => setPage(currentPage + 1)}
                                    aria-label="Next page"
                                >
                                    ›
                                </button>
                            </div>
                        </div>
                    </section>
                </div>
            </div>

            <style jsx>{`
        * {
          box-sizing: border-box;
        }

        .courier-rules-page {
          width: 100%;
          min-height: 100%;
          background: transparent;
          color: var(--nx-text);
          font-family: inherit;
          font-size: 14px;
        }

        .main {
          width: 100%;
          min-width: 0;
        }

        .content {
          width: 100%;
          max-width: 1800px;
          margin: 0 auto;
          padding: 26px 30px;
        }

        button,
        input,
        select {
          font: inherit;
        }

        button {
          cursor: pointer;
        }

        button:disabled {
          cursor: not-allowed;
          opacity: 0.4;
        }

        .page-heading {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 18px;
          margin-bottom: 22px;
        }

        .heading-left {
          display: flex;
          align-items: center;
          gap: 18px;
          min-width: 0;
        }

        .heading-icon {
          width: 58px;
          height: 58px;
          flex-shrink: 0;
          background: rgba(56, 119, 252, 0.1);
          color: #3877fc;
          border-radius: 12px;
          display: grid;
          place-items: center;
          font-size: 35px;
        }

        h1 {
          margin: 0 0 6px;
          font-size: 26px;
          font-weight: 700;
          letter-spacing: -0.55px;
          color: var(--nx-text);
        }

        .page-heading p {
          margin: 0;
          color: var(--nx-text-secondary);
          font-size: 14px;
        }

        .primary-btn {
          background: #3877fc;
          color: #fff;
          border: 1px solid #3877fc;
          border-radius: 8px;
          padding: 10px 17px;
          font-weight: 600;
          transition: background 0.15s ease, border-color 0.15s ease;
          white-space: nowrap;
        }

        .primary-btn:hover {
          background: #3877fc;
          border-color: #3877fc;
        }

        .add-btn {
          padding: 12px 18px;
        }

        .add-btn span {
          font-size: 17px;
          margin-right: 4px;
        }

        .stats-grid {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 14px;
          margin-bottom: 20px;
        }

        .stat-card {
          min-height: 88px;
          padding: 15px 18px;
          background: var(--nx-surface);
          border: 1px solid var(--nx-border);
          border-radius: 10px;
          display: flex;
          align-items: center;
          gap: 15px;
          box-shadow: 0 1px 3px rgba(20, 35, 70, 0.025);
          min-width: 0;
        }

        .stat-icon {
          width: 45px;
          height: 45px;
          flex-shrink: 0;
          border-radius: 50%;
          display: grid;
          place-items: center;
          font-size: 23px;
          font-weight: 700;
        }

        .blue {
          color: #3877fc;
          background: rgba(56, 119, 252, 0.1);
        }

        .green {
          color: #fff;
          background: #39b582;
        }

        .gray {
          color: #fff;
          background: #a2aec2;
        }

        .orange {
          color: #f5a623;
          background: rgba(245, 166, 35, 0.14);
          font-size: 30px;
        }

        .stat-copy {
          display: flex;
          flex-direction: column;
          gap: 5px;
          min-width: 0;
        }

        .stat-copy span {
          color: var(--nx-text-secondary);
          font-size: 13px;
          white-space: nowrap;
        }

        .stat-copy strong {
          font-size: 24px;
          line-height: 1;
          color: var(--nx-text);
        }

        .stat-copy .enabled {
          color: #139452;
          font-size: 21px;
        }

        .stat-copy .disabled {
          color: var(--nx-text-muted);
          font-size: 21px;
        }

        .switch {
          width: 39px;
          height: 22px;
          flex-shrink: 0;
          border: none;
          border-radius: 20px;
          background: #c2c8d2;
          padding: 3px;
          margin-left: auto;
        }

        .switch span {
          display: block;
          width: 16px;
          height: 16px;
          border-radius: 50%;
          background: #fff;
          transition: transform 0.2s;
        }

        .switch.on {
          background: #3877fc;
        }

        .switch.on span {
          transform: translateX(17px);
        }

        .filters {
          display: grid;
          grid-template-columns: minmax(180px, 2fr) repeat(3, minmax(125px, 1fr)) auto;
          gap: 10px;
          margin-bottom: 17px;
        }

        .filters select,
        .search-box {
          height: 41px;
          min-width: 0;
          background: var(--nx-surface);
          border: 1px solid var(--nx-border);
          border-radius: 7px;
          padding: 0 11px;
          color: var(--nx-text);
        }

        .filters select {
          width: 100%;
        }

        .search-box {
          display: flex;
          align-items: center;
          gap: 9px;
        }

        .search-box span {
          font-size: 25px;
          line-height: 1;
          color: var(--nx-text-secondary);
        }

        .search-box input {
          width: 100%;
          min-width: 0;
          border: none;
          outline: none;
          background: transparent;
          color: var(--nx-text);
        }

        .search-box:focus-within,
        .text-input:focus,
        .condition-row input:focus,
        .condition-row select:focus,
        .test-fields input:focus,
        .test-fields select:focus {
          border-color: #3877fc;
          outline: 2px solid rgba(23, 103, 230, 0.1);
        }

        .reset-btn {
          border: 1px solid #3877fc;
          background: var(--nx-surface);
          color: #3877fc;
          border-radius: 7px;
          padding: 0 18px;
          font-weight: 600;
        }

        .reset-btn:hover,
        .test-btn:hover {
          background: rgba(56, 119, 252, 0.1);
        }

        .form-card,
        .table-card {
          background: var(--nx-surface);
          border: 1px solid var(--nx-border);
          border-radius: 10px;
          overflow: hidden;
          margin-bottom: 18px;
          box-shadow: 0 2px 5px rgba(20, 35, 70, 0.025);
        }

        .form-heading {
          min-height: 50px;
          background: var(--nx-table-head-bg);
          display: flex;
          align-items: center;
          gap: 12px;
          padding: 9px 19px;
          border-bottom: 1px solid var(--nx-border);
        }

        .form-heading h2,
        .table-heading h2 {
          font-size: 17px;
          margin: 0;
          font-weight: 700;
          color: var(--nx-text);
        }

        .form-heading-note {
          color: var(--nx-text-muted);
          font-size: 13px;
          margin-left: 5px;
        }

        .plus-icon {
          width: 27px;
          height: 27px;
          flex-shrink: 0;
          display: grid;
          place-items: center;
          background: #3877fc;
          color: #fff;
          border-radius: 50%;
          font-size: 20px;
        }

        .form-body {
          display: grid;
          grid-template-columns: minmax(0, 1.12fr) minmax(0, 1.05fr) minmax(0, 0.9fr);
          padding: 19px 14px;
        }

        .form-column {
          min-width: 0;
          padding: 0 17px;
        }

        .conditions,
        .courier-column {
          border-right: 1px solid var(--nx-border);
        }

        .field-label {
          display: block;
          font-weight: 600;
          color: var(--nx-text);
          margin-bottom: 11px;
          font-size: 13px;
        }

        .field-label b {
          color: #e54848;
        }

        .text-input {
          width: 100%;
          height: 37px;
          border: 1px solid var(--nx-border);
          border-radius: 7px;
          padding: 0 11px;
          margin-bottom: 17px;
          outline: none;
          color: var(--nx-text);
        }

        .conditions h3 {
          margin: 0 0 12px;
          font-size: 15px;
          color: var(--nx-text);
        }

        .condition-row {
          display: grid;
          grid-template-columns: 22px minmax(85px, 1fr) minmax(75px, 0.9fr) minmax(55px, 0.7fr) 18px;
          align-items: center;
          gap: 7px;
          margin-bottom: 9px;
          min-height: 34px;
        }

        .condition-icon {
          width: 22px;
          color: var(--nx-text-secondary);
          font-size: 16px;
          text-align: center;
        }

        .condition-label {
          min-width: 0;
          color: var(--nx-text-secondary);
          font-size: 13px;
          white-space: nowrap;
        }

        .condition-row select,
        .condition-row input {
          width: 100%;
          min-width: 0;
          height: 33px;
          border: 1px solid var(--nx-border);
          border-radius: 6px;
          padding: 0 7px;
          background: var(--nx-surface);
          color: var(--nx-text);
          font-size: 13px;
          outline: none;
        }

        .condition-row .wide-select {
          grid-column: 3 / 5;
        }

        .condition-row .unit {
          font-size: 13px;
          color: var(--nx-text-secondary);
        }

        .priority-row {
          margin-top: 4px;
        }

        .column-description {
          margin: -4px 0 12px;
          color: var(--nx-text-muted);
          font-size: 12.5px;
          line-height: 1.5;
        }

        .courier-select-row {
          display: flex;
          align-items: center;
          gap: 8px;
          border: 1px solid var(--nx-border);
          border-radius: 7px;
          min-height: 43px;
          margin-bottom: 8px;
          padding: 0 9px;
          transition: border-color 0.15s;
        }

        .courier-select-row:focus-within {
          border-color: #9bbcf0;
        }

        .rank {
          font-weight: 700;
          color: var(--nx-text-secondary);
          width: 19px;
          flex-shrink: 0;
          font-size: 14px;
          text-align: center;
        }

        .courier-select-row select {
          flex: 1;
          min-width: 0;
          height: 34px;
          border: none;
          outline: none;
          background: transparent;
          color: var(--nx-text);
          font-size: 13px;
          font-weight: 500;
        }

        .courier-row-actions {
          display: flex;
          align-items: center;
          gap: 2px;
        }

        .courier-row-actions button {
          background: transparent;
          border: none;
          color: var(--nx-text-secondary);
          font-size: 15px;
          padding: 3px;
          line-height: 1;
        }

        .courier-row-actions button:hover:not(:disabled) {
          color: #3877fc;
        }

        .courier-row-actions .remove-courier {
          color: var(--nx-text-muted);
          font-size: 20px;
          margin-left: 2px;
        }

        .add-courier {
          margin-top: 4px;
          border: none;
          background: var(--nx-surface);
          color: #3877fc;
          font-weight: 600;
          padding: 6px 0;
          max-width: 100%;
          font-size: 13px;
        }

        .add-courier:focus {
          outline: 1px solid #9bbcf0;
        }

        .inline-warning {
          font-size: 13px;
          color: #c24141;
        }

        .strategy-column {
          padding-left: 20px;
        }

        .strategy-options {
          display: flex;
          flex-direction: column;
          gap: 13px;
          padding-top: 2px;
        }

        .radio-option {
          display: flex;
          align-items: center;
          gap: 9px;
          margin: 0;
          color: var(--nx-text-secondary);
          font-size: 13px;
          cursor: pointer;
          line-height: 1.4;
        }

        .radio-option input {
          width: 16px;
          height: 16px;
          flex-shrink: 0;
          accent-color: #3877fc;
          margin: 0;
        }

        .status-section {
          margin-top: 24px;
          padding-top: 15px;
          border-top: 1px solid var(--nx-border);
        }

        .status-toggle {
          display: flex;
          align-items: center;
          gap: 10px;
          cursor: pointer;
          color: var(--nx-text-secondary);
          font-size: 13px;
        }

        .status-toggle input {
          position: absolute;
          opacity: 0;
          pointer-events: none;
        }

        .toggle-track {
          width: 38px;
          height: 21px;
          background: #bfc8d6;
          border-radius: 20px;
          position: relative;
          transition: background 0.2s;
        }

        .toggle-track::after {
          content: "";
          position: absolute;
          width: 15px;
          height: 15px;
          background: #fff;
          border-radius: 50%;
          left: 3px;
          top: 3px;
          transition: transform 0.2s;
        }

        .status-toggle input:checked + .toggle-track {
          background: #3877fc;
        }

        .status-toggle input:checked + .toggle-track::after {
          transform: translateX(17px);
        }

        .status-toggle input:focus-visible + .toggle-track {
          outline: 2px solid #8db7f4;
          outline-offset: 2px;
        }

        .form-error {
          color: #c83c43;
          background: rgba(200, 60, 67, 0.1);
          border: 1px solid #f5d2d2;
          border-radius: 6px;
          padding: 8px 10px;
          font-size: 13px;
          margin: 13px 0 0;
        }

        .form-actions {
          display: flex;
          justify-content: flex-end;
          gap: 8px;
          margin-top: 28px;
        }

        .secondary-btn {
          border: 1px solid var(--nx-border);
          background: var(--nx-surface);
          color: var(--nx-text);
          padding: 9px 15px;
          border-radius: 7px;
        }

        .secondary-btn:hover {
          background: var(--nx-table-head-bg);
        }

        .table-heading {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 13px 16px;
          min-height: 65px;
        }

        .table-heading p {
          margin: 4px 0 0;
          color: var(--nx-text-muted);
          font-size: 12.5px;
        }

        .test-btn {
          background: var(--nx-surface);
          color: #3877fc;
          border: 1px solid #3877fc;
          border-radius: 7px;
          padding: 9px 13px;
          font-weight: 600;
          white-space: nowrap;
        }

        .test-btn-active {
          background: rgba(56, 119, 252, 0.1);
        }

        .test-panel {
          margin: 0 15px 14px;
          background: var(--nx-table-head-bg);
          border: 1px solid var(--nx-border);
          border-radius: 8px;
          padding: 15px;
        }

        .test-panel-heading {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 12px;
          margin-bottom: 14px;
        }

        .test-panel-heading strong {
          color: var(--nx-text);
          font-size: 14px;
        }

        .test-panel-heading p {
          color: var(--nx-text-secondary);
          margin: 5px 0 0;
          font-size: 13px;
          line-height: 1.5;
        }

        .simulation-tag {
          color: #8a6bd0;
          background: rgba(115, 85, 179, 0.14);
          border-radius: 20px;
          padding: 5px 9px;
          font-size: 12px;
          white-space: nowrap;
        }

        .test-fields {
          display: grid;
          grid-template-columns: repeat(4, minmax(120px, 1fr)) auto;
          align-items: end;
          gap: 11px;
        }

        .test-fields label {
          display: flex;
          flex-direction: column;
          gap: 6px;
          color: var(--nx-text-secondary);
          font-size: 12.5px;
          font-weight: 600;
        }

        .test-fields input,
        .test-fields select {
          height: 36px;
          border: 1px solid var(--nx-border);
          border-radius: 6px;
          background: var(--nx-surface);
          color: var(--nx-text);
          padding: 0 9px;
          outline: none;
          min-width: 0;
        }

        .test-results {
          margin-top: 15px;
          padding-top: 13px;
          border-top: 1px solid var(--nx-border);
          color: var(--nx-text);
          font-size: 13px;
        }

        .test-results > p { margin: 4px 0 0; color: var(--nx-text-secondary); line-height: 1.5; }
        .test-result-row.skipped { opacity: 0.7; }

        .test-result-list {
          margin-top: 9px;
          display: flex;
          flex-direction: column;
          gap: 7px;
        }

        .test-result-row {
          background: var(--nx-surface);
          border: 1px solid var(--nx-border);
          border-radius: 6px;
          padding: 9px 11px;
          display: flex;
          justify-content: space-between;
          gap: 12px;
          align-items: center;
        }

        .test-result-row > div:first-child {
          display: flex;
          flex-direction: column;
          gap: 3px;
        }

        .test-result-row span {
          color: var(--nx-text-muted);
          font-size: 12.5px;
        }

        .test-result-couriers {
          color: #3877fc;
          font-size: 12.5px;
          text-align: right;
        }

        .table-scroll {
          width: 100%;
          overflow-x: auto;
        }

        table {
          width: 100%;
          border-collapse: collapse;
          text-align: left;
          white-space: nowrap;
        }

        thead {
          background: var(--nx-table-head-bg);
        }

        th {
          padding: 12px 13px;
          font-weight: 700;
          color: var(--nx-text);
          font-size: 13px;
          border-bottom: 1px solid var(--nx-border);
        }

        td {
          padding: 12px 13px;
          border-bottom: 1px solid var(--nx-border);
          color: var(--nx-text);
          font-size: 13px;
          vertical-align: middle;
        }

        tbody tr:hover {
          background: rgba(56, 119, 252, 0.05);
        }

        tbody tr:last-child td {
          border-bottom: none;
        }

        .rule-name {
          font-weight: 600;
          color: var(--nx-text);
        }

        .conditions-cell {
          color: var(--nx-text-secondary);
        }

        .courier-list {
          display: flex;
          align-items: center;
          gap: 5px;
        }

        .courier-name {
          font-size: 12.5px;
          font-weight: 700;
        }

        .courier-separator {
          color: var(--nx-text-muted);
          margin-left: 5px;
          font-size: 14px;
        }

        .priority-badge {
          display: inline-flex;
          align-items: center;
          border-radius: 20px;
          padding: 4px 9px;
          font-size: 12px;
          font-weight: 600;
        }

        .priority-badge.high {
          background: rgba(214, 93, 46, 0.13);
          color: #d65d2e;
        }

        .priority-badge.medium {
          background: rgba(200, 145, 20, 0.16);
          color: #a77916;
        }

        .priority-badge.low {
          background: rgba(120, 130, 150, 0.16);
          color: var(--nx-text-secondary);
        }

        .status-badge {
          border: none;
          border-radius: 20px;
          padding: 5px 11px;
          font-size: 12.5px;
          font-weight: 600;
        }

        .status-badge.active {
          background: rgba(20, 160, 90, 0.15);
          color: #087c45;
        }

        .status-badge.inactive {
          background: rgba(120, 130, 150, 0.16);
          color: var(--nx-text-secondary);
        }

        .actions {
          display: flex;
          align-items: center;
          gap: 11px;
        }

        .actions button {
          width: 23px;
          height: 25px;
          display: grid;
          place-items: center;
          background: transparent;
          border: none;
          color: var(--nx-text-secondary);
          font-size: 18px;
          padding: 0;
        }

        .actions button:hover {
          color: #3877fc;
        }

        .empty-state {
          text-align: center;
          padding: 35px 15px;
          color: var(--nx-text-muted);
          white-space: normal;
        }

        .empty-state > span {
          display: block;
          font-size: 28px;
          margin-bottom: 6px;
        }

        .empty-state strong {
          display: block;
          color: var(--nx-text);
        }

        .empty-state p {
          margin: 5px 0 12px;
          font-size: 13px;
        }

        .empty-state button {
          border: 1px solid var(--nx-border);
          background: var(--nx-surface);
          color: #3877fc;
          border-radius: 6px;
          padding: 7px 12px;
        }

        .table-footer {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 12px 15px;
          color: var(--nx-text-secondary);
          font-size: 12.5px;
          border-top: 1px solid var(--nx-border);
        }

        .pagination {
          display: flex;
          align-items: center;
          gap: 5px;
        }

        .pagination button {
          height: 29px;
          min-width: 29px;
          border: 1px solid var(--nx-border);
          border-radius: 6px;
          background: var(--nx-surface);
          color: var(--nx-text);
          font-size: 13px;
        }

        .pagination button:disabled {
          opacity: 0.4;
          cursor: not-allowed;
        }

        .pagination .current-page {
          background: #3877fc;
          border-color: #3877fc;
          color: #fff;
        }

        @media (min-width: 1600px) {
          .content {
            padding: 30px 36px;
          }

          .form-body {
            padding: 22px 18px;
          }

          .form-column {
            padding-left: 20px;
            padding-right: 20px;
          }
        }

        @media (max-width: 1250px) {
          .content {
            padding: 22px 19px;
          }

          .stats-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }

          .filters {
            grid-template-columns: repeat(3, minmax(0, 1fr));
          }

          .search-box {
            grid-column: span 2;
          }

          .form-body {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            row-gap: 20px;
          }

          .conditions {
            border-right: 1px solid var(--nx-border);
          }

          .courier-column {
            border-right: none;
          }

          .strategy-column {
            grid-column: 1 / -1;
            border-top: 1px solid var(--nx-border);
            padding: 18px 17px 0;
          }

          .strategy-options {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }

          .form-actions {
            margin-top: 18px;
          }

          .table-scroll table {
            min-width: 920px;
          }
        }

        @media (max-width: 760px) {
          .content {
            padding: 17px 12px;
          }

          .page-heading {
            align-items: flex-start;
          }

          .heading-left {
            gap: 10px;
          }

          .heading-icon {
            width: 43px;
            height: 43px;
            font-size: 26px;
          }

          h1 {
            font-size: 18px;
            line-height: 1.3;
          }

          .page-heading p {
            font-size: 12.5px;
            line-height: 1.5;
          }

          .add-btn {
            padding: 9px 10px;
            font-size: 12.5px;
          }

          .add-btn span {
            margin-right: 1px;
          }

          .stats-grid {
            gap: 8px;
          }

          .stat-card {
            padding: 10px;
            gap: 9px;
            min-height: 72px;
          }

          .stat-icon {
            width: 33px;
            height: 33px;
            font-size: 17px;
          }

          .stat-copy span {
            font-size: 12px;
          }

          .stat-copy strong,
          .stat-copy .enabled,
          .stat-copy .disabled {
            font-size: 18px;
          }

          .switch {
            width: 34px;
            height: 20px;
            padding: 2px;
          }

          .switch span {
            width: 16px;
            height: 16px;
          }

          .switch.on span {
            transform: translateX(14px);
          }

          .filters {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
          }

          .search-box {
            grid-column: 1 / -1;
          }

          .filters select,
          .search-box {
            height: 39px;
            font-size: 12.5px;
          }

          .reset-btn {
            min-height: 39px;
            font-size: 12.5px;
          }

          .form-heading {
            padding: 9px 12px;
          }

          .form-heading h2 {
            font-size: 15px;
          }

          .form-heading-note {
            display: none;
          }

          .form-body {
            grid-template-columns: 1fr;
            padding: 10px 12px;
            row-gap: 0;
          }

          .form-column {
            padding: 15px 3px;
            border-right: none;
            border-bottom: 1px solid var(--nx-border);
          }

          .conditions {
            border-right: none;
          }

          .courier-column {
            border-right: none;
          }

          .strategy-column {
            grid-column: auto;
            border-top: none;
            border-bottom: none;
            padding-top: 16px;
          }

          .condition-row {
            grid-template-columns: 20px minmax(80px, 1fr) minmax(72px, 0.9fr) minmax(52px, 0.7fr) 15px;
            gap: 5px;
          }

          .condition-label {
            font-size: 12.5px;
          }

          .condition-row select,
          .condition-row input {
            font-size: 12.5px;
            padding: 0 5px;
          }

          .strategy-options {
            grid-template-columns: 1fr;
            gap: 12px;
          }

          .form-actions {
            margin-top: 20px;
          }

          .table-heading {
            padding: 12px;
          }

          .table-heading h2 {
            font-size: 15px;
          }

          .table-heading p {
            font-size: 12px;
          }

          .test-btn {
            padding: 8px 9px;
            font-size: 12.5px;
          }

          .test-panel {
            margin: 0 10px 10px;
            padding: 11px;
          }

          .test-panel-heading {
            flex-direction: column;
          }

          .test-fields {
            grid-template-columns: 1fr 1fr;
          }

          .test-fields .primary-btn {
            grid-column: 1 / -1;
          }

          .test-result-row {
            align-items: flex-start;
            flex-direction: column;
          }

          .test-result-couriers {
            text-align: left;
          }

          .table-footer {
            flex-wrap: wrap;
            padding: 11px;
          }
        }

        @media (max-width: 380px) {
          .heading-icon {
            display: none;
          }

          .add-btn {
            font-size: 12px;
          }

          .stat-card {
            gap: 6px;
            padding: 8px;
          }

          .stat-icon {
            width: 28px;
            height: 28px;
            font-size: 14px;
          }

          .stat-copy span {
            font-size: 11px;
          }

          .stat-copy strong,
          .stat-copy .enabled,
          .stat-copy .disabled {
            font-size: 16px;
          }
        }
      
        /* Finishing touches */
        .content { max-width: 1320px; padding: 20px 28px 40px; }
        .primary-btn, .reset-btn, .test-btn, .secondary-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 38px; transition: background 0.15s ease; }
        .primary-btn:hover { background: #2563e0; border-color: #2563e0; }
        .heading-icon { width: 50px; height: 50px; }
        h1 { font-size: 23px; letter-spacing: -0.3px; }
        .green { color: #14a05a; background: rgba(20, 160, 90, 0.14); }
        .gray { color: var(--nx-text-secondary); background: rgba(120, 130, 150, 0.16); }
        .search-box { color: var(--nx-text-muted); }
        .text-input { background: var(--nx-surface); }
        .condition-icon { display: grid; place-items: center; }
        .courier-row-actions { gap: 4px; }
        .courier-row-actions button, .actions button { width: 30px; height: 30px; display: grid; place-items: center; padding: 0; border-radius: 7px; color: var(--nx-text-secondary); }
        .courier-row-actions button:hover:not(:disabled), .actions button:hover { background: rgba(56, 119, 252, 0.1); color: #3877fc; }
        .courier-row-actions .remove-courier:hover:not(:disabled), .actions .delete-action:hover { background: rgba(200, 60, 67, 0.1); color: #d0454c; }
        .actions { gap: 4px; }
        .add-courier { background: var(--nx-surface); cursor: pointer; }
        .radio-option { padding: 3px 0; }
        .strategy-options { gap: 9px; }
        .courier-name { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--nx-text); }
        .courier-separator { margin: 0 2px 0 0; }
        .status-badge { display: inline-flex; align-items: center; gap: 6px; }
        .status-badge::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
        .status-badge.active { color: #148a50; }
        .empty-state > span { display: grid; place-items: center; }
        .courier-rules-page :is(button, select, input):focus-visible { outline: 2px solid #3877fc; outline-offset: 1px; }
        .search-box input:focus-visible { outline: none; }
        @media (max-width: 1250px) {
          .table-scroll table { min-width: 0; }
          table { white-space: normal; }
          .courier-list { flex-wrap: wrap; }
        }
        @media (max-width: 760px) {
          .content { padding: 14px 12px 28px; }
          .page-heading { flex-wrap: wrap; }
          .add-btn { width: 100%; font-size: 13.5px; }
          h1 { font-size: 18px; }
          .heading-icon { width: 43px; height: 43px; }
          thead { display: none; }
          tbody, tbody tr, td { display: block; }
          tbody tr { padding: 12px; border-bottom: 1px solid var(--nx-border); }
          tbody tr:last-child { border-bottom: 0; }
          td { padding: 5px 0; border: 0; }
          td[data-label] { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: 10px; }
          td[data-label]::before { content: attr(data-label); color: var(--nx-text-muted); font-size: 12px; }
          td[data-label] > :global(span), .status-badge { justify-self: start; }
          .row-number { display: none; }
          .rule-name { font-size: 14.5px; }
        }
        /* Create rule form */
        .form-card { scroll-margin-top: 84px; }
        .form-body { padding: 20px 14px 18px; }
        .field-label, .conditions h3 { margin-bottom: 9px; font-size: 13.5px; font-weight: 700; }
        .text-input { height: 40px; font-size: 13.5px; }
        .text-input[aria-invalid="true"] { border-color: #d0454c; }
        .condition-row { min-height: 38px; margin-bottom: 8px; grid-template-columns: 22px minmax(98px, 0.9fr) minmax(92px, 1fr) minmax(62px, 0.75fr) 18px; }
        .condition-row select, .condition-row input { height: 38px; border-radius: 8px; padding: 0 9px; }
        .condition-row .wide-select { grid-column: 3 / 5; }
        .condition-label { font-size: 13px; }
        .courier-select-row { min-height: 46px; border-radius: 9px; }
        .courier-select-row { gap: 6px; padding: 0 6px; }
        .courier-select-row select { font-size: 13px; font-weight: 600; }
        .courier-row-actions { gap: 0; }
        .courier-row-actions button { width: 27px; }
        .add-courier { width: 100%; height: 42px; margin: 0; padding: 0 12px; border: 1px dashed var(--nx-input-border); border-radius: 9px; font-size: 13px; }
        .add-courier:disabled { color: var(--nx-text-muted); opacity: 1; cursor: not-allowed; }
        .add-courier:hover:not(:disabled) { border-color: #3877fc; background: rgba(56, 119, 252, 0.05); }
        .strategy-options { gap: 8px; padding-top: 0; }
        .radio-option { align-items: flex-start; padding: 8px 11px; border: 1px solid var(--nx-border); border-radius: 9px; transition: border-color 0.15s ease, background 0.15s ease; }
        .radio-option:hover { border-color: #3877fc; }
        .radio-option.selected { border-color: #3877fc; background: rgba(56, 119, 252, 0.07); }
        .radio-option input { margin-top: 2px; }
        .radio-option strong { display: block; color: var(--nx-text); font-size: 13px; font-weight: 650; }
        .radio-option small { display: block; color: var(--nx-text-muted); font-size: 12px; }
        .status-section { display: flex; align-items: center; justify-content: space-between; margin-top: 14px; padding-top: 14px; }
        .status-section .field-label { margin: 0; }
        /* Holds the hidden checkbox: without this it hangs below the window and lets the whole app, navbar included, scroll */
        .status-toggle { position: relative; min-width: 96px; font-size: 13px; }
        .form-footer { display: flex; align-items: center; justify-content: space-between; gap: 18px; min-height: 68px; padding: 12px 31px; border-top: 1px solid var(--nx-border); background: var(--nx-table-head-bg); }
        .form-footer p { min-width: 0; margin: 0; }
        .form-summary strong, .form-summary span { display: block; font-size: 13px; line-height: 1.5; }
        .form-summary strong { color: var(--nx-text); }
        .form-summary span { color: var(--nx-text-secondary); }
        .form-error { font-size: 13px; font-weight: 600; }
        .form-actions { margin: 0; flex-shrink: 0; }
        .secondary-btn { font-weight: 600; }

        /* Columns keep their width, so paging and switching a rule on or off does not move the table */
        @media (min-width: 761px) {
          table { table-layout: fixed; white-space: normal; }
          th, td { padding: 12px 10px; }
          td { height: 56px; overflow-wrap: anywhere; }
          .courier-list { flex-wrap: wrap; row-gap: 2px; }
          .status-badge, .priority-badge, .courier-name { white-space: nowrap; }
          .table-scroll { min-height: 268px; }
        }
        @media (min-width: 761px) and (max-width: 1250px) {
          .table-scroll table { min-width: 860px; }
        }
        @media (max-width: 760px) {
          table { display: block; }
          colgroup { display: none; }
          .form-column { padding: 16px 3px; }
          .form-footer { flex-direction: column; align-items: stretch; padding: 14px; gap: 12px; }
          .form-footer p { min-height: 40px; }
          .form-actions { display: grid; grid-template-columns: 1fr 1fr; }
        }

        /* Standard sizes: compact header, KPI cards and filter bar */
        .page-heading { margin-bottom: 14px; }
        .heading-left { gap: 12px; }
        .heading-icon { width: 40px; height: 40px; border-radius: 10px; }
        .heading-icon :global(svg) { width: 21px; height: 21px; }
        h1 { margin-bottom: 2px; font-size: 19px; }
        .page-heading p { font-size: 13px; }
        .add-btn { min-height: 36px; padding: 0 14px; font-size: 13px; }
        .stats-grid { gap: 12px; margin-bottom: 12px; }
        .stat-card { min-height: 60px; padding: 9px 14px; gap: 11px; }
        .stat-icon { width: 34px; height: 34px; }
        .stat-icon :global(svg) { width: 17px; height: 17px; }
        .stat-copy { gap: 3px; }
        .stat-copy span { font-size: 13px; font-weight: 700; color: var(--nx-text); }
        .stat-copy strong { font-size: 18px; }
        .stat-copy .enabled, .stat-copy .disabled { font-size: 15px; }
        .switch { width: 34px; height: 20px; padding: 2px; }
        .switch.on span { transform: translateX(14px); }
        .filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
        .filters select, .search-box, .reset-btn { height: 34px; min-height: 34px; padding: 0 10px; font-size: 12.5px; }
        .search-box { flex: 0 1 260px; }
        .filters select { width: 136px; }
        .reset-btn { padding: 0 14px; }
        .form-heading { min-height: 44px; padding: 7px 18px; }
        .form-heading h2, .table-heading h2 { font-size: 15px; }
        .plus-icon { width: 24px; height: 24px; }
        .table-heading { min-height: 56px; padding: 10px 16px; }
        .test-btn, .form-actions button { min-height: 36px; padding: 0 14px; font-size: 13px; }
        .form-footer { min-height: 60px; padding-top: 10px; padding-bottom: 10px; }
        @media (min-width: 981px) and (max-width: 1250px) {
          .stats-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
        }
        @media (max-width: 760px) {
          .stats-grid { gap: 8px; }
          .stat-card { min-height: 54px; padding: 8px 10px; gap: 9px; }
          .stat-icon { width: 30px; height: 30px; }
          .stat-copy span { font-size: 12px; white-space: normal; }
          .stat-copy strong { font-size: 16px; }
          .stat-copy .enabled, .stat-copy .disabled { font-size: 13.5px; }
          .filters { display: grid; grid-template-columns: 1fr 1fr; }
          .filters select { width: 100%; }
          h1 { font-size: 17px; }
        }
      `}</style>
        </div>
    );
}
