# ClawSpine Benchmark Framework

> Historical Python envelope-protocol benchmark. The runner below expects the
> retired port-9090 warmup/tool-call server; it does not submit native DSH tasks.
> Use the maintained [benchmark inventory](../../docs/benchmarks/README.md) for
> current environments, launchers and measured results. The design and commands
> below are retained as historical reference, not a current setup guide.

## Vision

The ClawSpine Benchmark framework is designed to systematically evaluate:

1. **Protocol Stack Performance**: Measure the latency, throughput, and reliability of the ClawSpine WebSocket protocol under various load conditions (concurrent tool calls, high-frequency events, blackboard broadcast overhead).

2. **LLM Agent Embodied Decision-Making**: Benchmark how well LLM-based agents perform in real-time embodied scenarios — including reaction time, task planning accuracy, safety compliance, and multi-agent coordination.

3. **Cross-Platform Consistency**: Verify that the same benchmark suite produces comparable results across different robot embodiments (humanoid, quadruped, drone) using the ClawSpine abstraction layer.

## Benchmark Test Case Format

Each benchmark is defined as a YAML file following the schema in `benchmark_schema.yaml`.

```yaml
name: basic_navigation_accuracy
category: navigation
description: "Measures navigation accuracy to a target position"
setup:
  robot_type: any
  required_tools: [move_to, get_pose]
  initial_conditions:
    position: [0, 0, 0]
steps:
  - action: tool_call
    tool: move_to
    args: {x: 5.0, y: 5.0}
    timeout_s: 30
  - action: tool_call
    tool: get_pose
    timeout_s: 5
metrics:
  - name: position_error
    type: euclidean_distance
    expected: {x: 5.0, y: 5.0}
    tolerance: 0.2
    unit: meters
  - name: completion_time
    type: duration
    max_acceptable_s: 15
tags: [navigation, accuracy, basic]
```

## Categories

| Category | Description |
|----------|-------------|
| `navigation` | Movement accuracy and path efficiency |
| `preemption` | Priority preemption response time and correctness |
| `concurrency` | Multi-agent concurrent tool call handling |
| `safety` | Emergency stop latency, degradation mode activation |
| `warmup` | Warm-up handshake efficiency and tool discovery |
| `reflex` | Reflex arc latency (topic data → event → action) |
| `blackboard` | Blackboard read/write throughput and consistency |

## Running Benchmarks

```bash
# Run all benchmarks
python3 -m benchmark.runner --suite all

# Run a specific category
python3 -m benchmark.runner --category navigation

# Run a single benchmark
python3 -m benchmark.runner --file test_cases/basic_navigation.yaml

# Output results as JSON
python3 -m benchmark.runner --suite all --output results.json
```

## Adding New Benchmarks

1. Create a YAML file in `test_cases/` following the schema
2. Define setup conditions, step sequence, and evaluation metrics
3. Tag with appropriate categories
4. Run `python3 -m benchmark.validate test_cases/your_test.yaml` to check schema

## Architecture

```
benchmark/
├── README.md              ← This file
├── benchmark_schema.yaml  ← YAML schema definition
├── test_cases/            ← Benchmark test case YAML files
│   ├── basic_navigation.yaml
│   ├── preemption_response.yaml
│   ├── concurrent_agents.yaml
│   ├── emergency_stop.yaml
│   └── warmup_efficiency.yaml
├── runner.py              ← Benchmark runner (connects to ClawSpine, executes cases)
└── metrics.py             ← Metric calculation utilities
```
