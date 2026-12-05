import { test } from 'node:test';
import assert from 'node:assert/strict';
import {commentAnchorId,isCommentMessage} from '../src/browser/component-bridge.ts';
test('explicit component keys retain identity after a text rewrite and repeated blocks stay distinct',()=>{
 assert.equal(commentAnchorId('section','Before',1,'pricing'),commentAnchorId('section','After',1,'pricing'));
 assert.notEqual(commentAnchorId('p','Repeat',1),commentAnchorId('p','Repeat',2));
});
test('comment protocol refuses oversized, malformed and non-finite frame geometry',()=>{
 const anchor={id:'h1:test:1',kind:'h1',text:'Title',top:0,left:0,width:100,height:30,visible:true};
 assert.ok(isCommentMessage({channel:'artifactkit.comments',type:'select',anchor}));
 assert.equal(isCommentMessage({channel:'artifactkit.comments',type:'select',anchor:{...anchor,top:Infinity}}),false);
 assert.equal(isCommentMessage({channel:'artifactkit.comments',type:'anchors',anchors:Array(1001).fill(anchor)}),false);
 assert.equal(isCommentMessage({channel:'wrong',type:'select',anchor}),false);
});

test('selection points are optional and must be finite bounded viewport coordinates',()=>{
 const anchor={id:'button:key:run:1',kind:'button',text:'Run',top:0,left:0,width:100,height:30,visible:true};
 assert.ok(isCommentMessage({channel:'artifactkit.comments',type:'select',anchor,point:{x:42,y:18}}));
 assert.equal(isCommentMessage({channel:'artifactkit.comments',type:'select',anchor,point:{x:NaN,y:18}}),false);
 assert.equal(isCommentMessage({channel:'artifactkit.comments',type:'select',anchor,point:{x:1e12,y:18}}),false);
});
