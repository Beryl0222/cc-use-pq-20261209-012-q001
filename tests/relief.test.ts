import test from "node:test";
import assert from "node:assert/strict";
import {Timetable} from "../src/network/timetable.js";
import {Workbench} from "../src/ride/ledger.js";
import {TableReader} from "../src/stream/table.js";
import {Bundles} from "../src/stream/bundle.js";
import {intake} from "../src/office/intake.js";
import {rights} from "../src/office/accessibility.js";
import {reliefs,suspensions} from "../src/office/relief.js";
import {issue,board,suspend,relief,pack,folder,put} from "./fixture.js";

/** A hub-and-spoke schedule: the direct bridge can be suspended while a later alternate still runs. */
function reliefTimes(){
  const call=(stop:string,arrive:number,depart=arrive)=>({stop,arrive,depart});
  return {
    festival:"Relief",
    stops:[
      {id:"Gate",label:"入口",stepFree:true,minimum:0},
      {id:"Hub",label:"中转站",stepFree:true,minimum:0},
      {id:"Dock",label:"码头",stepFree:true,minimum:1},
      {id:"Ice",label:"冰场",stepFree:true,minimum:0}
    ],
    trips:[
      {id:"Feed",line:"L1",places:6,chairs:2,fare:200,calls:[call("Gate",10),call("Hub",20,21)]},
      {id:"Bridge",line:"L2",places:4,chairs:1,fare:100,calls:[call("Hub",27),call("Ice",36)]},
      {id:"Alt",line:"L2",places:8,chairs:2,fare:150,calls:[call("Hub",45),call("Ice",55)]},
      {id:"Later",line:"L3",places:8,chairs:2,fare:120,calls:[call("Gate",40),call("Ice",58)]},
      {id:"Back",line:"L3",places:8,chairs:2,fare:120,calls:[call("Ice",62),call("Gate",80)]}
    ],
    walks:[
      {from:"Hub",to:"Dock",minutes:5,stepFree:true},
      {from:"Dock",to:"Ice",minutes:6,stepFree:true}
    ],
    sources:[
      {id:"Desk",dispatch:true,boarding:[]},
      {id:"FeedCar",dispatch:false,boarding:["Feed"]},
      {id:"BridgeCar",dispatch:false,boarding:["Bridge","Alt"]},
      {id:"LoopCar",dispatch:false,boarding:["Later","Back"]}
    ]
  };
}
const reliefModel=()=>new Timetable(reliefTimes());

function receive(input:Buffer,target=new Workbench(reliefModel())){
  const reader=new TableReader();
  const batches=new Bundles(part=>target.submit(part));
  reader.push(input,row=>batches.row(row));
  reader.finish();
  batches.finish(reader.offset);
  return target;
}
const origin=(desk:Workbench)=>desk.schedule.origin("Desk",0);
const first=(ticket="Alpha",places=2,chairs=0)=>
  pack("D1","Desk",1,[issue(ticket,places,chairs,1,80,"Gate","Ice")]);
const ride=(ticket="Alpha")=>pack("N1","FeedCar",1,[board(ticket,"Feed","Gate",10)]);
const shut=(at=22,why="中转桥停开")=>pack("D2","Desk",2,[suspend("Bridge","Hub","Ice",at,why)]);

test("停开确认后已用票段继续用于原账，未用区间保留原因",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  const ticket=desk.tickets.get("Alpha");
  assert.equal(ticket.status,"open");
  assert.deepEqual(ticket.itinerary.map(c=>[c.segment.trip,c.state]),
    [["Feed","boarded"],["Bridge","released"]]);
  assert.deepEqual(ticket.relief?.retained,{trip:"Bridge",from:"Hub",to:"Ice"});
  assert.equal(ticket.relief?.state,"unresolved");
  const feed=desk.tickets.loads.report(desk.schedule.trip("Feed"))[0];
  assert.deepEqual(feed.used,{places:2,chairs:0});
  assert.deepEqual(feed.reserved,{places:0,chairs:0});
  assert.deepEqual(desk.tickets.loads.report(desk.schedule.trip("Bridge"))[0].reserved,{places:0,chairs:0});
});

test("已在中转的人拿到真正能接走的晚班车",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  const offer=desk.tickets.offer("Alpha",22,1);
  assert.equal(offer.from,"Hub");
  assert.deepEqual(offer.plans.map(p=>p.rides.map(r=>r.segment.trip)),[["Alt"]]);
  assert.equal(offer.plans[0].arrive,55);
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"firm",at:23,until:0,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  const ticket=desk.tickets.get("Alpha");
  assert.equal(ticket.relief?.state,"firm");
  const active=ticket.itinerary.filter(c=>["boarded","reserved"].includes(c.state));
  assert.deepEqual(active.map(c=>[c.segment.trip,c.state]),[["Feed","boarded"],["Alt","reserved"]]);
});

test("救济与新票不能各自承诺同一区间同一个座位",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"firm",at:23,until:0,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  // Alt holds 2 of 8 places for Alpha from Hub to Ice.
  assert.equal(desk.tickets.loads.room({trip:"Alt",first:0,last:1}).places,6);
  assert.throws(()=>receive(pack("D3","Desk",3,[issue("Big",7,0,23,80,"Hub","Ice")]),desk),{code:"no_route"});
  // A ticket for the still-available interval keeps the remaining seats usable.
  receive(pack("D3","Desk",3,[issue("Small",3,0,23,80,"Hub","Ice")]),desk);
  assert.deepEqual(desk.tickets.loads.report(desk.schedule.trip("Alt"))[0].reserved,{places:5,chairs:0});
});

test("带有效期的临时候选过期后只保留原到达承诺",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"provisional",at:23,until:45,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  const ticket=desk.tickets.get("Alpha");
  assert.equal(ticket.relief?.state,"provisional");
  assert.equal(ticket.relief?.expires,45);
  assert.deepEqual(ticket.itinerary.filter(c=>c.provisional).map(c=>c.segment.trip),["Alt"]);
  assert.equal(desk.tickets.loads.report(desk.schedule.trip("Alt"))[0].reserved.places,2);
  // Boarding before expiry turns the candidate into a firm commitment.
  desk.tickets.board({kind:"board",ticket:"Alpha",trip:"Alt",stop:"Hub",at:44,chairReady:true,
    point:{from:0,to:0,row:0,sha256:""}},desk.schedule.origin("BridgeCar",0));
  const boarded=desk.tickets.get("Alpha");
  assert.equal(boarded.relief?.state,"firm");
  assert.equal(boarded.relief?.expires,null);
});

test("临时候选过期后不再占座，旅客端仍看到原承诺",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"provisional",at:23,until:45,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  // The next accepted event at or after the expiry releases the candidate hold.
  receive(pack("D3","Desk",3,[issue("Other",1,0,45,80,"Hub","Ice")]),desk);
  const ticket=desk.tickets.get("Alpha");
  assert.equal(ticket.relief?.state,"unresolved");
  assert.equal(ticket.itinerary.some(c=>c.provisional),false);
  // Alt now holds only Other's single place; Alpha's provisional two places were released.
  assert.equal(desk.tickets.loads.report(desk.schedule.trip("Alt"))[0].reserved.places,1);
});

test("旅客端能辨别何时可上车及过期后仍有效的承诺",()=>folder(async dir=>{
  const raw=Buffer.concat([first(),ride(),shut(),pack("D3","Desk",3,[relief("Alpha","provisional",23,45)])]);
  const read=await intake(await put(dir,"tape",raw),reliefModel(),1);
  const live=rights(read,"Alpha",44);
  assert.equal(live.boardable,true);
  assert.deepEqual(live.legs.filter(l=>l.provisional).map(l=>l.state),["reserved"]);
  const lapsed=rights(read,"Alpha",45);
  assert.equal(lapsed.boardable,false);
  assert.deepEqual(lapsed.legs.filter(l=>l.provisional).map(l=>l.state),["expired"]);
  assert.equal(lapsed.relief?.state,"unresolved");
  assert.equal(lapsed.relief?.originalDeadline,80);
  assert.deepEqual(lapsed.relief?.retained,{trip:"Bridge",from:"Hub",to:"Ice"});
  assert.deepEqual(lapsed.legs.filter(l=>l.state==="boarded").map(l=>l.trip),["Feed"]);
}));

test("未完整接收的停开材料不改变原票，整块与逐字节结果一致",()=>folder(async dir=>{
  const whole=Buffer.concat([first(),ride(),shut()]);
  const cut=whole.subarray(0,whole.length-1);
  const short=await intake(await put(dir,"short",cut),reliefModel(),8192,true);
  assert.equal(short.fault?.code,"partial_row");
  const kept=short.desk.tickets.get("Alpha");
  assert.deepEqual(kept.itinerary.map(c=>[c.segment.trip,c.state]),
    [["Feed","boarded"],["Bridge","reserved"]]);
  assert.equal(kept.relief,null);
  const one=await intake(await put(dir,"whole",whole),reliefModel(),1);
  const many=await intake(await put(dir,"whole",whole),reliefModel(),131072);
  assert.deepEqual(suspensions(one),suspensions(many));
  assert.deepEqual(reliefs(one,30),reliefs(many,30));
}));

test("停开重传不重复释放资源且序号连续",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  const bridge=()=>desk.tickets.loads.report(desk.schedule.trip("Bridge"))[0];
  assert.deepEqual(bridge().reserved,{places:0,chairs:0});
  receive(shut(),desk);
  assert.deepEqual(bridge().reserved,{places:0,chairs:0});
  assert.equal(desk.tickets.get("Alpha").itinerary.filter(c=>c.state==="released").length,1);
  assert.equal(desk.tickets.closures.all().length,1);
});

test("办不成时保留区间和原因，且不占用任何替代席位",()=>{
  // The original promise (arrive by 45) cannot be met once Bridge stops: Alt arrives 55.
  const desk=receive(Buffer.concat([
    pack("D1","Desk",1,[issue("Alpha",2,0,1,45,"Gate","Ice")]),ride(),shut()]));
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"firm",at:23,until:0,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  const ticket=desk.tickets.get("Alpha");
  assert.equal(ticket.relief?.state,"unresolved");
  assert.equal(ticket.relief?.reason,"中转桥停开");
  assert.deepEqual(ticket.relief?.retained,{trip:"Bridge",from:"Hub",to:"Ice"});
  assert.deepEqual(desk.tickets.offer("Alpha",23,3).plans,[]);
  assert.equal(desk.tickets.loads.report(desk.schedule.trip("Alt"))[0].reserved.places,0);
});

test("替代路线未完全明确时备用车仍可为不受影响的区间出票",()=>{
  // Alpha's onward Bridge leg is unresolved, but the unaffected Gate->Ice service keeps selling.
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  assert.equal(desk.tickets.get("Alpha").relief?.state,"unresolved");
  receive(pack("D3","Desk",3,[issue("Tourist",2,0,23,80,"Gate","Ice")]),desk);
  assert.equal(desk.tickets.get("Tourist").itinerary[0].segment.trip,"Later");
  assert.deepEqual(desk.tickets.loads.report(desk.schedule.trip("Later"))[0].reserved,{places:2,chairs:0});
});

test("过期后的临时候选不能再用以上车核销",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"provisional",at:23,until:40,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  // 42 is after expiry 40 but still before Alt's 45 departure.
  assert.throws(()=>receive(pack("B1","BridgeCar",1,[board("Alpha","Alt","Hub",42)]),desk),
    {code:"coupon"});
});

test("可履约时调度直接发确定新票",()=>{
  const desk=receive(Buffer.concat([first(),ride(),shut()]));
  desk.tickets.relief({kind:"relief",ticket:"Alpha",mode:"auto",at:23,until:0,
    point:{from:0,to:0,row:0,sha256:""}},origin(desk));
  const ticket=desk.tickets.get("Alpha");
  assert.equal(ticket.relief?.state,"firm");
  assert.equal(ticket.relief?.expires,null);
  assert.deepEqual(ticket.itinerary.filter(c=>c.state==="reserved").map(c=>c.segment.trip),["Alt"]);
});

test("值班台列出受影响旅客及其可上车的确定新票",()=>folder(async dir=>{
  const raw=Buffer.concat([first(),ride(),shut(),pack("D3","Desk",3,[relief("Alpha","firm",23)])]);
  const read=await intake(await put(dir,"tape",raw),reliefModel(),2);
  const row=reliefs(read,30).rows[0];
  assert.equal(row.ticket,"Alpha");
  assert.equal(row.relief,"firm");
  assert.equal(row.boardable,true);
  assert.equal(row.expires,null);
  assert.deepEqual(row.next&&[row.next.trip,row.next.from,row.next.to],["Alt","Hub","Ice"]);
}));
